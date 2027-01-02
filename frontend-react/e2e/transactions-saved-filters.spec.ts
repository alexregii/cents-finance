import {expect, openApp, replaceControlledInput, test} from "./helpers";

test("guarda, reabre, renombra y elimina vistas de movimientos sin mutar el ledger @chromium-only", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  // Isolate saved views from the bank check triggered by a full page reload.
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), connections: []}});
  });
  await openApp(page, "/?tab=transactions");
  await expect(page.locator(".transactions-page")).toHaveAttribute("data-screen-ready", "true");

  const mutations: string[] = [];
  page.on("request", (request) => {
    if (["POST", "PATCH", "PUT", "DELETE"].includes(request.method())) mutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
  });

  await page.getByRole("button", {name: "Buscar movimientos"}).click();
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await replaceControlledInput(search, "vista-guardada-e2e-a");
  await page.waitForURL((url) => url.searchParams.get("q") === "vista-guardada-e2e-a");
  const menuButton = page.getByRole("button", {name: "Más opciones de movimientos"});
  const showViews = async () => {
    await menuButton.click();
    await page.getByRole("dialog").getByRole("button", {name: "Vistas guardadas", exact: true}).click();
  };
  await showViews();
  const saveButton = page.getByRole("button", {name: "Guardar filtros actuales"});
  await saveButton.scrollIntoViewIfNeeded();
  const scrollBeforeEditor = await page.evaluate(() => window.scrollY);
  await saveButton.click();
  const name = page.getByRole("textbox", {name: "Nombre de la vista"});
  await expect(name).toBeFocused();
  const scrollAtEditor = await page.evaluate(() => window.scrollY);
  expect(scrollAtEditor).toBe(scrollBeforeEditor);
  await name.press("Escape");
  await expect(menuButton).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollAtEditor);

  await showViews();
  await saveButton.click();
  await name.fill("Revisión mensual");
  await name.press("Enter");
  const selector = page.getByRole("combobox", {name: "Vista", exact: true});
  const manage = async () => {
    await showViews();
    await page.getByRole("button", {name: "Gestionar vistas"}).click();
  };
  await manage();
  const saved = await page.evaluate(() => JSON.parse(localStorage.getItem("miscuentas.session.transactions.saved-views.v1") || "null"));
  expect(saved.version).toBe(1);
  expect(saved.views[0].filters.query).toBe("vista-guardada-e2e-a");
  expect(JSON.stringify(saved)).not.toMatch(/"amount"|"results"|"summary"|"total"/i);
  const savedId = saved.views[0].id as string;
  await expect(selector).toHaveValue(savedId);
  await page.reload();
  await expect(page.locator(".transactions-page")).toHaveAttribute("data-screen-ready", "true");
  await manage();
  await expect(selector.locator(`option[value="${savedId}"]`)).toHaveText("Revisión mensual");
  await selector.selectOption(savedId);
  await page.keyboard.press("Escape");

  await replaceControlledInput(search, "vista-guardada-e2e-b");
  await page.waitForURL((url) => url.searchParams.get("q") === "vista-guardada-e2e-b");
  const restoredQuery = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/transactions/" && response.request().method() === "GET" && url.searchParams.get("q") === "vista-guardada-e2e-a";
  });
  await showViews();
  await page.getByRole("button", {name: "Revisión mensual", exact: true}).click();
  await page.waitForURL((url) => url.searchParams.get("q") === "vista-guardada-e2e-a");
  await restoredQuery;
  await expect(search).toHaveValue("vista-guardada-e2e-a");

  await page.goBack();
  await expect(search).toHaveValue("vista-guardada-e2e-b");
  await page.goForward();
  await expect(search).toHaveValue("vista-guardada-e2e-a");

  await manage();
  await expect(selector).toHaveValue(savedId);
  await page.getByRole("button", {name: "Renombrar"}).click();
  const rename = page.getByRole("textbox", {name: "Nombre de la vista"});
  await rename.fill("Cierre de mes");
  await rename.press("Enter");
  await manage();
  await expect(selector.locator("option:checked")).toHaveText("Cierre de mes");

  await page.getByRole("button", {name: "Eliminar vista"}).click();
  await expect(menuButton).toBeFocused();
  await showViews();
  await expect(page.getByText("Sin vistas guardadas.")).toBeVisible();
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem("miscuentas.session.transactions.saved-views.v1") || "{\"views\":[]}"))).toMatchObject({views: []});
  expect(mutations).toEqual([]);
});

test("abrir una vista sin filtros limpia el estado anterior y reinicia la página @webkit-only", async ({page}) => {
  await openApp(page, "/?tab=transactions&q=filtro-inicial&page=3");
  await expect(page.locator(".transactions-page")).toHaveAttribute("data-screen-ready", "true");
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await expect(search).toHaveValue("filtro-inicial");
  await page.getByRole("button", {name: "Limpiar filtros", exact: true}).click();
  await expect(search).toHaveValue("");

  const views = page.getByRole("button", {name: "Vistas guardadas", exact: true});
  await views.click();
  await page.getByRole("button", {name: "Guardar filtros actuales"}).click();
  const name = page.getByRole("textbox", {name: "Nombre de la vista"});
  await name.fill("Todos los movimientos");
  await name.press("Enter");
  await openApp(page, "/?tab=transactions&q=filtro-nuevo&page=3");
  await expect(page.locator(".transactions-page")).toHaveAttribute("data-screen-ready", "true");
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === "filtro-nuevo" && url.searchParams.get("page") === "3");
  await expect(search).toHaveValue("filtro-nuevo");

  const resetRequest = page.waitForResponse((response) => {
    const url = new URL(response.url());
    return url.pathname === "/api/transactions/" && response.request().method() === "GET" && !url.searchParams.has("q") && url.searchParams.get("page") === "1";
  });
  await views.click();
  await page.getByRole("button", {name: "Todos los movimientos", exact: true}).click();
  await resetRequest;
  await expect(search).toHaveValue("");
  await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.get("q"))).toBeNull();
  await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.get("page"))).toBe("1");
  await expect.poll(() => page.evaluate(() => new URL(window.location.href).searchParams.get("analytics"))).toBe("all");
  for (let cycle = 0; cycle < 2; cycle += 1) {
    await page.goBack();
    await expect(page).toHaveURL((url) => url.searchParams.get("q") === "filtro-nuevo" && url.searchParams.get("page") === "3");
    await expect(search).toHaveValue("filtro-nuevo");
    await page.goForward();
    await expect(page).toHaveURL((url) => !url.searchParams.has("q") && url.searchParams.get("page") === "1");
    await expect(search).toHaveValue("");
  }
});

test("Vistas en PC devuelve el foco a la lista y permite cerrarla desde la barra", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=transactions");
  const views = page.getByRole("button", {name: "Vistas guardadas", exact: true});
  await views.click();
  const save = page.getByRole("button", {name: "Guardar filtros actuales"});
  await save.press("Enter");
  const name = page.getByRole("textbox", {name: "Nombre de la vista"});
  await name.fill("Pendientes");
  await name.press("Enter");
  await expect(views).toBeFocused();
  await views.click();
  await page.getByRole("button", {name: "Gestionar vistas"}).press("Enter");
  await page.keyboard.press("Escape");
  await expect(views).toBeFocused();
  await views.click();
  await page.getByRole("button", {name: "Gestionar vistas"}).press("Enter");
  await page.getByRole("dialog").getByRole("button", {name: "Volver", exact: true}).press("Enter");
  await expect(save).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(views).toBeFocused();
  await views.click();
  await expect(save).toBeFocused();
  await views.click();
  await expect(save).toBeHidden();
  await expect(views).toBeFocused();
});
