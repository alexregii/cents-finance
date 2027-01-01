import type {Page} from "playwright/test";
import {apiContext, expect, openApp, runAppSteps, test} from "./helpers";

async function findCategory(page: Page, term: string) {
  const response = await page.request.get(`/api/search/?q=${encodeURIComponent(term)}`);
  const payload = await response.json();
  const item = payload.groups.find((group: {id: string}) => group.id === "categories")?.items[0] as {id: string; title: string} | undefined;
  expect(item?.id).toMatch(/^category:\d+$/);
  return {id: Number(item!.id.slice("category:".length)), title: item!.title};
}

function decodedUrl(page: Page) {
  return decodeURIComponent(page.url().replaceAll("+", " "));
}

const chromiumSteps: Array<{title: string; run: (page: Page) => Promise<void>}> = [];

function addChromiumStep(title: string, run: (page: Page) => Promise<void>) {
  chromiumSteps.push({title, run});
}

addChromiumStep("Ctrl+K busca un movimiento y abre su deep link canónico", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await openApp(page, "/?tab=transactions&q=hola+caracola");

  const transactionsSearch = page.getByRole("searchbox");
  await expect(transactionsSearch).toHaveValue("hola caracola");

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  await expect(dialog).toBeVisible();
  const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
  await search.fill("supermercado");
  const result = dialog.getByRole("option", {name: /Compra supermercado E2E/}).first();
  await expect(result).toBeVisible();
  await result.click();

  await expect(page).toHaveURL((url) => (
    url.pathname === "/"
    && url.searchParams.get("tab") === "transactions"
    && url.searchParams.get("q") === "Compra supermercado E2E"
  ));
  await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
  await expect(transactionsSearch).toHaveValue("Compra supermercado E2E");
});

test("al abrir Perfiles CSV desde la barra el foco espera al resultado de la consulta", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/?tab=accounts");
  const {promise, resolve} = Promise.withResolvers<void>();
  await page.route("**/api/imports/", async route => {
    await promise;
    await route.fulfill({status: 422, json: {detail: "Perfiles no disponibles"}});
  }, {times: 1});
  await page.getByRole("button", {name: "Buscar y ejecutar", exact: true}).press("Enter");
  const palette = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  await palette.getByRole("searchbox").fill("Perfiles CSV");
  await expect(palette.getByRole("option", {name: /Perfiles CSV/})).toBeVisible();
  await page.keyboard.press("Enter");
  try {
    await expect(page.locator("#main-content")).toBeFocused();
  } finally {
    resolve();
  }
  const retry = page.locator(".settings-view").getByRole("button", {name: "Reintentar"});
  await expect(retry).toBeFocused();
  await retry.press("Enter");
  await expect(page.getByRole("button", {name: "Nuevo perfil"})).toBeFocused();
});

test("el acceso global del lateral conserva la consulta de Movimientos y la fila al cancelar", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 470});
  await openApp(page, "/?tab=transactions&q=E2E");
  const search = page.getByRole("button", {name: "Buscar y ejecutar", exact: true});
  const local = page.locator(".transactions-tools__find input");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const rows = page.locator(".ui-statement-ledger__summary");
  await expect(rows.first()).toBeVisible();
  await expect(local).toHaveValue("E2E");
  await expect(search).toHaveCount(1);
  await expect(search.locator("kbd")).toBeInViewport({ratio: 1});
  const y = await page.evaluate(() => {window.scrollTo(0, 170); return window.scrollY;});
  expect(y).toBeGreaterThan(0);
  const visibleRows = await rows.allTextContents();
  await search.click();
  await dialog.getByRole("searchbox").fill("Plan");
  await expect(dialog.getByRole("option", {name: /Plan Abrir sección/})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(search).toBeFocused();
  await expect(local).toHaveValue("E2E");
  expect(await rows.allTextContents()).toEqual(visibleRows);
  expect(await page.evaluate(() => window.scrollY)).toBe(y);

  await local.focus();
  await page.keyboard.press("Control+k");
  await expect(dialog.getByRole("searchbox")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(local).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(y);

  await page.keyboard.press("Control+k");
  await dialog.getByRole("searchbox").click();
  await page.locator(".command-palette-backdrop").click({position: {x: 4, y: 4}});
  await expect(dialog).toHaveCount(0);
  await expect(local).toBeFocused();
  await expect(local).toHaveValue("E2E");
  expect(await page.evaluate(() => window.scrollY)).toBe(y);
});

test("los atajos no abren otro diálogo detrás de Más opciones", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  for (const tab of ["transactions", "review"]) {
    await openApp(page, `/?tab=${tab}`);
    const menu = page.locator(`#${tab}-menu-trigger`);
    await menu.press("Enter");
    const sheet = page.locator("dialog[open]");
    await expect(sheet).toBeVisible();
    for (const shortcut of ["Control+k", "Meta+k"]) {
      await page.keyboard.press(shortcut);
      await expect(page.locator(".command-palette")).toHaveCount(0);
      await expect(sheet.locator(":focus")).toHaveCount(1);
    }
    await page.keyboard.press("Escape");
    await expect(sheet).toHaveCount(0);
    await expect(menu).toBeFocused();
    await menu.press("Enter");
    await sheet.getByRole("button", {name: /^Buscar/}).click();
    await expect(sheet).toHaveCount(0);
    await expect(page.locator(".command-palette input")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(menu).toBeFocused();
  }
});

test("Escape cierra primero Buscar y después el detalle del día en Plan", async ({page}) => {
  for (const width of [1366, 390]) {
    await page.setViewportSize({width, height: 768});
    await openApp(page, "/?tab=planning&plan_month=2026-12");
    const day = page.locator('.planning-calendar-day[data-date="2026-12-10"]');
    const detail = page.locator("#planning-calendar-detail-2026-12-10");
    const trigger = page.locator(width === 390 ? "#app-command-trigger" : "#rail-command-trigger");
    for (const shortcut of [true, false]) {
      await day.press("Enter");
      await expect(detail).toBeVisible();
      if (shortcut) await page.keyboard.press("Control+k");
      else await trigger.click();
      await page.locator(".command-palette input").click();
      await page.keyboard.press("Escape");
      await expect(page.locator(".command-palette")).toHaveCount(0);
      await expect(detail).toBeVisible();
      await expect(shortcut ? day : trigger).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(detail).toHaveCount(0);
      await expect(day).toBeFocused();
    }
  }
});

test("al abrir Plan se anuncia la sección y Atrás recupera la consulta, el foco y la fila", async ({page}) => {
  for (const width of [1366, 390]) {
    await page.setViewportSize({width, height: 700});
    await openApp(page, "/?tab=transactions&q=E2E");
    const local = page.locator(".transactions-tools__find input");
    const rows = page.locator(".ui-statement-ledger__summary");
    const title = page.getByRole("heading", {name: "Plan", exact: true});
    const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
    await expect(rows.first()).toBeVisible();
    await expect(local).toHaveValue("E2E");
    const results = await rows.allTextContents();
    await local.click();
    const top = await page.evaluate(() => {window.scrollTo(0, 200); return window.scrollY;});
    expect(top).toBeGreaterThan(0);
    await page.keyboard.press("Control+k");
    await dialog.getByRole("searchbox").fill("Plan");
    await page.keyboard.press("Enter");
    await expect(page).toHaveTitle("Plan · Cents");
    await expect(title).toBeFocused();
    await expect(title).toBeInViewport({ratio: 1});
    await expect(title).toHaveCSS("outline-style", "solid");
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    const reading = await page.evaluate(() => {window.scrollTo(0, 200); return window.scrollY;});
    if (width === 390) expect(reading).toBeGreaterThan(0);
    await page.keyboard.press("Tab");
    await expect(page.locator(width === 390 ? ".app-command-trigger" : ".app-section-action")).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(reading);
    await page.goBack();
    await expect(page).toHaveTitle("Movimientos · Cents");
    await expect(dialog).toBeHidden();
    await expect(local).toBeFocused();
    await expect(local).toHaveValue("E2E");
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(top);
    expect(await rows.allTextContents()).toEqual(results);
    expect(await page.evaluate(() => JSON.stringify(history.state))).not.toMatch(/Plan|E2E/);
    await page.goForward();
    await expect(title).toBeFocused();
  }
});

test("al regresar del buscador a Revisión se conserva la fila tras actualizar los dos orígenes", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 470});
  await openApp(page, "/?tab=review");
  const menu = page.locator("#review-menu-trigger");
  const rows = page.locator("[data-review-item]");
  const actions = page.locator(".review-primary-bar");
  await expect(rows).toHaveCount(4);
  await expect(actions).toBeVisible();
  await menu.focus();
  const top = await page.evaluate(() => {window.scrollTo(0, 100); return window.scrollY;});
  expect(top).toBeGreaterThan(0);
  const first = await rows.first().boundingBox();
  await page.keyboard.press("Enter");
  await page.getByRole("dialog").getByRole("button", {name: "Buscar", exact: true}).click();
  await page.getByRole("dialog").getByRole("searchbox").fill("Plan");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeFocused();
  const returnToReview = async (position: number) => {
    const bank = page.waitForResponse("**/api/bank-review/");
    await page.goBack();
    await bank;
    await expect(menu).toBeFocused();
    await expect(rows).toHaveCount(4);
    await expect(actions).toBeVisible();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(position);
  };
  await returnToReview(top);
  expect((await rows.first().boundingBox())!.y).toBeCloseTo(first!.y, 0);

  await page.mouse.move(750, 300);
  await page.mouse.wheel(0, -50);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBeLessThan(top);
  const adjusted = await page.evaluate(() => {window.scrollTo(0, 20); return window.scrollY;});
  await page.goForward();
  await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeFocused();
  await returnToReview(adjusted);
});

test("las flechas muestran la opción que ejecutará Intro incluso si llegan más resultados", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 470});
  await openApp(page, "/?tab=transactions");
  await expect(page.locator(".ui-statement-ledger")).toBeVisible();
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const input = dialog.getByRole("searchbox", {name: "Buscar en toda la app"});
  await expect(input).toBeFocused();
  const options = dialog.getByRole("option");
  const n = await options.count();
  expect(n).toBeGreaterThan(5);
  for (let i = 1; i < n; i++) {
    await page.keyboard.press("ArrowDown");
    await expect(options.nth(i)).toHaveAttribute("aria-selected", "true");
    await expect(options.nth(i)).toBeInViewport({ratio: 1});
  }
  await expect(input).toBeFocused();
  await expect(input).toBeInViewport({ratio: 1});

  await page.setViewportSize({width: 320, height: 667});
  await expect.poll(() => input.evaluate(field => field.clientWidth)).toBeGreaterThan(150);
  const clipped = await dialog.locator("strong, small").evaluateAll(labels => labels
    .filter(label => label.scrollHeight > label.clientHeight + 1 || label.scrollWidth > label.clientWidth + 1)
    .map(label => label.textContent));
  expect(clipped).toEqual([]);
  await page.setViewportSize({width: 1024, height: 470});

  let release!: () => void;
  const response = new Promise<void>(resolve => {release = resolve;});
  await page.route("**/api/search/", async route => {
    await response;
    await route.fulfill({json: {query: "Plan", groups: [{id: "transactions", label: "Movimientos", items: [
      {id: "transaction:1", title: "Plan del viaje", detail: "Hoy", href: "/?tab=transactions&q=Plan"},
    ]}]}});
  });
  await input.fill("Plan");
  await page.keyboard.press("ArrowDown");
  const create = dialog.getByRole("option", {name: /Añadir al plan/});
  await expect(create).toHaveAttribute("aria-selected", "true");
  release();
  await expect(dialog.getByRole("option", {name: /Plan del viaje/})).toBeVisible();
  await expect(create).toBeInViewport({ratio: 1});
  await expect(create).toHaveAttribute("aria-selected", "true");
  await page.keyboard.press("Enter");
  await expect(page.getByRole("group", {name: "¿Qué quieres añadir?"})).toBeVisible();
});

test("Ctrl+K abre Añadir al plan en la primera visita desde Resumen", async ({page}) => {
  await openApp(page, "/?tab=dashboard");
  await page.keyboard.press("Control+k");
  await page.getByRole("option", {name: /Añadir al plan/}).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "planning");
  const choice = page.getByRole("group", {name: "¿Qué quieres añadir?"});
  await expect(choice.getByRole("button", {name: "Presupuesto", exact: true})).toBeFocused();
});

test("Ctrl+K abre la categoría exacta y atrás/adelante restauran origen, consulta y foco", async ({page}) => {
  const sourceUrl = "/?tab=transactions&kind=expense&month=2026-07";
  const searchTerm = "Comida E2E";
  await openApp(page, sourceUrl);

  const {id: categoryId} = await findCategory(page, searchTerm);

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
  await search.fill(searchTerm);
  const sourceAtSelection = page.url();
  await dialog.getByRole("option", {name: /Comida E2E/}).click();

  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "settings"
    && url.searchParams.get("settings_section") === "classification"
    && url.searchParams.get("category") === String(categoryId)
    && !url.searchParams.has("q"));
  expect(decodedUrl(page)).not.toContain(searchTerm);
  const row = page.locator(`.catalog-row[data-category-id="${categoryId}"]`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("aria-current", "location");
  await expect(row).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL((url) => url.pathname === new URL(sourceAtSelection).pathname
    && url.searchParams.get("tab") === "transactions"
    && url.searchParams.get("kind") === "expense"
    && url.searchParams.get("month") === "2026-07");
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue(searchTerm);
  await expect(search).toBeFocused();

  await page.goForward();
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryId));
  await expect(dialog).toBeHidden();
  await expect(row).toBeFocused();
});

addChromiumStep("el historial conserva cada búsqueda al encadenar categorías y volver a avanzar", async (page) => {
  const sourceUrl = "/?tab=transactions&kind=expense&month=2026-07";
  await openApp(page, sourceUrl);

  const selectCategory = async (title: string) => {
    await page.keyboard.press("Control+k");
    const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
    const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
    await search.fill(title);
    const result = dialog.getByRole("option", {name: new RegExp(title)}).first();
    await expect(result).toBeVisible();
    await result.click();
  };

  const categoryB = await findCategory(page, "Comida E2E");
  const categoryC = await findCategory(page, "Vivienda E2E");
  const rowB = page.locator(`.catalog-row[data-category-id="${categoryB.id}"]`);
  const rowC = page.locator(`.catalog-row[data-category-id="${categoryC.id}"]`);

  await selectCategory(categoryB.title);
  await expect(rowB).toBeFocused();
  await selectCategory(categoryC.title);
  await expect(rowC).toBeFocused();
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
  const state = await page.evaluate(() => JSON.stringify(window.history.state));
  expect(state).not.toContain("Comida E2E");
  expect(state).not.toContain("Vivienda E2E");
  expect(decodedUrl(page)).not.toContain("Comida E2E");
  expect(decodedUrl(page)).not.toContain("Vivienda E2E");

  await page.goBack();
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryB.id));
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue(categoryC.title);
  await expect(search).toBeFocused();

  await page.goBack();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "transactions"
    && url.searchParams.get("kind") === "expense"
    && url.searchParams.get("month") === "2026-07");
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue(categoryB.title);
  await expect(search).toBeFocused();

  await page.goForward();
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryB.id));
  await expect(dialog).toBeHidden();
  await expect(rowB).toBeFocused();

  await page.goForward();
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryC.id));
  await expect(dialog).toBeHidden();
  await expect(rowC).toBeFocused();
});

addChromiumStep("buscar la categoría abierta conserva entradas distintas aunque la URL se repita", async (page) => {
  const term = "Comida E2E";
  const {id: categoryId, title} = await findCategory(page, term);
  const categoryUrl = `/?settings_section=classification&category=${categoryId}&tab=settings`;
  const isCategoryUrl = (url: URL) => url.searchParams.get("tab") === "settings"
    && url.searchParams.get("settings_section") === "classification"
    && url.searchParams.get("category") === String(categoryId);
  const row = page.locator(`.catalog-row[data-category-id="${categoryId}"]`);
  await openApp(page, categoryUrl);
  await expect(row).toBeFocused();
  const originalUrl = page.url();

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
  await search.fill(term);
  await dialog.getByRole("option", {name: new RegExp(title)}).first().click();
  await expect(page).toHaveURL(isCategoryUrl);
  expect(page.url()).toBe(originalUrl);
  const state = await page.evaluate(() => JSON.stringify(window.history.state));
  expect(state).not.toContain(term);

  await page.goBack();
  await expect(page).toHaveURL(isCategoryUrl);
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue(term);
  await expect(search).toBeFocused();

  await page.goForward();
  await expect(page).toHaveURL(isCategoryUrl);
  await expect(dialog).toBeHidden();
  await expect(row).toBeFocused();
});

addChromiumStep("el deep link de categoría inactiva preserva borradores y filtro del catálogo", async (page) => {
  const sourceUrl = "/?tab=settings&settings_section=classification";
  const categoryName = `Archivada E2E ${Date.now()}`;
  await openApp(page, sourceUrl);
  const {origin, headers} = await apiContext(page);
  const created = await page.request.post(`${origin}/api/categories/`, {
    headers,
    data: {name: categoryName, kind: "expense", parent: "", color: "#777777", icon: "", active: false, exclude_from_analytics: false},
  });
  expect(created.status()).toBe(201);
  const categoryId = (await created.json()).category.id as number;

  const settings = page.locator(".settings-view");
  const newCategory = settings.getByRole("button", {name: "Nueva categoría", exact: true});
  await newCategory.click();
  const draft = settings.getByLabel("Nombre", {exact: true});
  const parent = settings.getByRole("combobox", {name: "Categoría principal", exact: true});
  await parent.selectOption({label: "Vivienda E2E"});
  await draft.fill("Borrador pendiente E2E");
  await expect(draft).toHaveValue("Borrador pendiente E2E");
  const closeEditor = async () => {
    await page.keyboard.press("Escape");
    await expect(draft).toHaveCount(0);
    await expect(newCategory).toBeFocused();
  };
  const verifyDraft = async () => {
    await newCategory.click();
    await expect(draft).toHaveValue("Borrador pendiente E2E");
    await expect(parent.locator("option:checked")).toHaveText("Vivienda E2E");
    await closeEditor();
  };
  await closeEditor();
  const catalogSearch = settings.getByLabel("Buscar categorías");
  await catalogSearch.fill("Vivienda E2E");
  await expect(catalogSearch).toHaveValue("Vivienda E2E");
  const position = (await newCategory.boundingBox())!.y;
  await verifyDraft();
  expect((await newCategory.boundingBox())!.y).toBeCloseTo(position, 0);

  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", {name: "Buscar y ejecutar"});
  const search = dialog.getByPlaceholder("Buscar movimientos, cuentas, categorías…");
  await search.fill(categoryName);
  await dialog.getByRole("option", {name: new RegExp(categoryName)}).click();

  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryId)
    && url.searchParams.get("tab") === "settings"
    && !url.searchParams.has("q"));
  expect(decodedUrl(page)).not.toContain(categoryName);
  const row = page.locator(`.catalog-row[data-category-id="${categoryId}"]`);
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("aria-current", "location");
  await expect(row).toBeFocused();
  await expect(row).toContainText("Inactiva");
  await verifyDraft();
  await expect(catalogSearch).toHaveValue("Vivienda E2E");

  await page.goBack();
  await expect(page).toHaveURL(sourceUrl);
  await expect(dialog).toBeVisible();
  await expect(search).toHaveValue(categoryName);
  await expect(search).toBeFocused();
  await expect(draft).toHaveCount(0);
  await expect(catalogSearch).toHaveValue("Vivienda E2E");

  await page.goForward();
  await expect(page).toHaveURL((url) => url.searchParams.get("category") === String(categoryId));
  await expect(dialog).toBeHidden();
  await expect(row).toBeFocused();
  await verifyDraft();
  await expect(catalogSearch).toHaveValue("Vivienda E2E");
});

addChromiumStep("un ID de categoría inexistente ofrece una salida accionable", async (page) => {
  await openApp(page, "/?tab=settings&settings_section=classification&category=999999");
  await expect(page.getByText("No se encontró esa categoría.")).toBeVisible();
  await page.getByRole("button", {name: "Volver al catálogo"}).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "settings"
    && url.searchParams.get("settings_section") === "classification"
    && !url.searchParams.has("category"));
  await expect(page.getByLabel("Buscar categorías")).toBeVisible();
});

test("Ctrl+K conserva deep links, historial y estados de catálogo @chromium-only", async ({browser}, testInfo) => {
  await runAppSteps(browser, testInfo, chromiumSteps, (step, page) => step.run(page));
});
