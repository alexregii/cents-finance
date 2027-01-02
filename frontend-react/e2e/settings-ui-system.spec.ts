import type {Page, TestInfo} from "playwright/test";
import {expect, openApp, runAppSteps, test} from "./helpers";

const scenarioTimeout = 30_000;

async function verifySettingsDestinations(page: Page, testInfo: TestInfo, width: number) {
  await page.setViewportSize({width, height: 900});
  await openApp(page, "/?tab=settings");

  const main = page.locator("#main-content");
  const settings = main.locator(".settings-view");
  const index = settings.locator(".settings-index");
  const wide = width >= 1024;
  const destinations = wide ? settings.locator(".settings-secondary-nav") : index;
  const appearance = settings.getByRole("button", {name: wide ? "Apariencia y privacidad" : "Volver a Ajustes"});
  await expect(index.getByRole("heading", {name: wide ? "Apariencia y privacidad" : "Apariencia", exact: true})).toBeVisible();
  await expect(destinations.getByRole("heading", {name: wide ? "Gestión" : "Más ajustes", exact: true})).toBeVisible();
  const mineral = index.getByRole("button", {name: "Mineral Claro"});
  const basalt = index.getByRole("button", {name: "Basalt Oscuro"});
  const privacy = index.getByRole("switch", {name: "Ocultar importes"});
  await expect(mineral).toHaveAttribute("aria-pressed", "true");
  await expect(basalt).toHaveAttribute("aria-pressed", "false");
  await expect(privacy).toHaveAttribute("aria-checked", "false");
  const [light, dark] = await index.locator(".settings-theme").evaluateAll((buttons) => buttons.map((button) => {
    const {x, y, right} = button.getBoundingClientRect();
    return {x, y, right};
  }));
  expect(light.y).toBe(dark.y);
  expect(light.right).toBeLessThan(dark.x);
  if (wide) {
    const menu = await destinations.boundingBox();
    expect(menu!.x + menu!.width).toBeLessThan(light.x);
    expect(menu!.y).toBeLessThan(light.y);
    await expect(appearance).toHaveAttribute("aria-current", "page");
    await expect(mineral.locator(".settings-theme-sample")).toBeVisible();
    expect((await mineral.locator(".settings-theme-sample").boundingBox())!.height).toBeLessThanOrEqual(56);
    await mineral.press("Tab");
    await expect(basalt).toBeFocused();
    await expect(basalt).toHaveCSS("outline-style", "solid");
    await expect(basalt).toHaveCSS("outline-offset", "3px");
    await expect(mineral).toHaveAttribute("aria-pressed", "true");
    await expect(mineral.locator(".lucide-circle-check")).toBeVisible();
  }
  await expect(destinations.getByRole("button", {name: /General/})).toHaveCount(0);
  await expect(destinations.getByRole("button", {name: /^Seguridad/})).toBeVisible();
  await expect(destinations.getByRole("button", {name: /MCP/})).toBeVisible();
  await expect(destinations.getByRole("button", {name: /Clasificación/})).toBeVisible();
  await expect(destinations.getByRole("button", {name: /Importación/})).toBeVisible();
  await expect(destinations.getByRole("button", {name: /Datos y copias/})).toBeVisible();
  await expect(settings.locator('input[type="file"]')).toHaveCount(0);
  await expect(settings.getByLabel("Porcentaje")).toHaveCount(0);

  const expectNoOverflow = async () => {
    const geometry = await page.evaluate(() => ({
      documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      viewportWidth: document.documentElement.clientWidth,
    }));
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);
  };
  const capture = async (destination: string) => {
    if (width !== 390 && width !== 1440) return;
    await page.waitForTimeout(220);
    await page.screenshot({path: testInfo.outputPath(`settings-${destination}-${width}.png`), fullPage: true});
  };
  await expectNoOverflow();
  await capture("index");

  const browserColor = page.locator('meta[name="theme-color"]');
  const headerColor = () => page.locator(".app-header").evaluate((element) => getComputedStyle(element).backgroundColor);
  const mineralColor = await headerColor();
  await expect(browserColor).toHaveAttribute("content", mineralColor);
  await basalt.click();
  await expect(basalt).toHaveAttribute("aria-pressed", "true");
  const basaltColor = await headerColor();
  expect(basaltColor).not.toBe(mineralColor);
  await expect(browserColor).toHaveAttribute("content", basaltColor);
  await privacy.press("Space");
  await expect(privacy).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(".app-frame")).toHaveClass(/privacy-mode/);
  await page.reload();
  await expect(basalt).toHaveAttribute("aria-pressed", "true");
  await expect(browserColor).toHaveAttribute("content", basaltColor);
  await expect(privacy).toHaveAttribute("aria-checked", "true");
  await privacy.click();
  await mineral.click();
  await expect(page.locator(".app-frame")).not.toHaveClass(/privacy-mode/);
  await expect(mineral).toHaveAttribute("aria-pressed", "true");
  await expect(browserColor).toHaveAttribute("content", mineralColor);

  await destinations.getByRole("button", {name: /Clasificación/}).click();
  await expect(page).toHaveURL(/settings_section=classification/);
  await expect(settings.getByRole("heading", {name: "Categorías", exact: true})).toBeVisible();
  const createCategory = settings.getByRole("button", {name: "Nueva categoría", exact: true});
  await expect(createCategory).toBeVisible();
  await expect(settings.getByRole("heading", {name: "Nueva categoría", exact: true})).toHaveCount(0);
  await expect(settings.getByRole("region", {name: "Árbol de categorías"})).toBeVisible();
  await expect(settings.locator(".catalog-tree:visible")).toHaveCount(1);
  await page.goBack();
  await expect(index).toBeVisible();
  await page.goForward();
  await expect(settings.getByRole("heading", {name: "Categorías", exact: true})).toBeVisible();
  const categoryGeometry = await page.evaluate(async () => {
    // Include the first frames after the hidden catalog becomes visible again.
    const root = document.documentElement;
    let documentWidth = 0;
    for (let frame = 0; frame < 8; frame++) {
      documentWidth = Math.max(documentWidth, root.scrollWidth, document.body.scrollWidth);
      await new Promise(requestAnimationFrame);
    }
    return {documentWidth, viewportWidth: root.clientWidth};
  });
  expect(categoryGeometry.documentWidth).toBeLessThanOrEqual(categoryGeometry.viewportWidth);
  await capture("categories");

  await createCategory.click();
  const categoryName = settings.getByLabel("Nombre", {exact: true});
  await expect(categoryName).toBeFocused();
  await categoryName.fill("Categoría borrador E2E");
  await page.keyboard.press("Escape");
  await expect(createCategory).toBeFocused();
  const categorySearch = settings.getByLabel("Buscar categorías");
  await categorySearch.fill("Vivienda");
  await settings.getByRole("button", {name: "Reglas", exact: true}).click();
  await expect(settings.getByRole("button", {name: "Nueva regla"})).toBeVisible();
  await settings.getByRole("button", {name: "Categorías", exact: true}).click();
  await createCategory.click();
  await expect(categoryName).toHaveValue("Categoría borrador E2E");
  await settings.getByRole("button", {name: "Cerrar editor de categoría"}).click();
  await expect(categorySearch).toHaveValue("Vivienda");

  await settings.getByRole("button", {name: "Reglas", exact: true}).click();
  await expect(settings.getByRole("button", {name: "Nueva regla"})).toBeVisible();
  await expect(settings.getByLabel("Autoaplicar sugerencias de IA")).toHaveCount(0);
  await expect(settings.getByRole("heading", {name: "Control"})).toHaveCount(0);
  await expect(settings.locator(".automation-control-stats")).toHaveCount(0);
  expect(await settings.locator(".catalog-tree:visible").count()).toBe(0);
  await expectNoOverflow();
  await capture("rules");

  const newRule = settings.getByRole("button", {name: "Nueva regla"});
  await newRule.click();
  const ruleDescription = settings.getByLabel("Texto a reconocer");
  await ruleDescription.fill("Borrador de regla E2E");
  await page.keyboard.press("Escape");
  await expect(newRule).toBeFocused();

  await appearance.click();
  await expect(settings.locator(".settings-index")).toBeVisible();
  await expect(wide ? appearance : settings.locator('.settings-index-link[data-settings-index-section="classification"]')).toBeFocused();
  await destinations.getByRole("button", {name: /Clasificación/}).click();
  await createCategory.click();
  await expect(categoryName).toHaveValue("Categoría borrador E2E");
  await settings.getByRole("button", {name: "Cerrar editor de categoría"}).click();
  await expect(categorySearch).toHaveValue("Vivienda");
  await settings.getByRole("button", {name: "Reglas", exact: true}).click();
  await expect(settings.getByRole("button", {name: "Nueva regla"})).toBeVisible();
  await expect(ruleDescription).toBeHidden();
  await newRule.click();
  await expect(ruleDescription).toBeFocused();
  await expect(ruleDescription).toHaveValue("Borrador de regla E2E");
  await settings.getByRole("button", {name: "Cerrar editor de regla"}).click();
  await expect(ruleDescription).toBeHidden();
  await newRule.click();
  await expect(ruleDescription).toHaveValue("Borrador de regla E2E");
  await page.keyboard.press("Escape");

  await appearance.click();
  await expect(settings.locator(".settings-index")).toBeVisible();

  await destinations.getByRole("button", {name: /Importación/}).click();
  await expect(settings.getByRole("button", {name: "Nuevo perfil"})).toBeVisible();
  await expect(settings.locator('input[type="file"]')).toHaveCount(0);
  await expectNoOverflow();
  await capture("import-profiles");
  const importSection = settings.getByRole("region", {name: "Importación"});
  await importSection.getByRole("button", {name: "Nuevo perfil"}).click();
  const profileName = importSection.getByLabel("Nombre");
  await profileName.fill("Perfil borrador E2E");
  await page.keyboard.press("Escape");
  await appearance.click();
  await destinations.getByRole("button", {name: /Importación/}).click();
  await importSection.getByRole("button", {name: "Nuevo perfil"}).click();
  await expect(profileName).toHaveValue("Perfil borrador E2E");

}

for (const [browserTag, widths] of [["@chromium-only", [320, 1024]], ["@webkit-only", [390, 1440]]] as const) {
  test(`Ajustes organiza destinos y conserva accesibilidad en ${widths.join("/")}px`, {tag: ["@app-critical", browserTag]}, async ({browser}, testInfo) => {
    await runAppSteps(
      browser,
      testInfo,
      widths.map((width) => ({title: `${width}px`, width})),
      ({width}, page) => verifySettingsDestinations(page, testInfo, width),
      {defaultTimeoutMs: scenarioTimeout},
    );
  });
}

test("Mineral reserva el blanco continuo para PC y sincroniza el color del navegador", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=settings");
  const header = page.locator(".app-header");
  const rail = page.locator(".desktop-rail");
  const mobile = await header.evaluate(el => getComputedStyle(el).backgroundColor);
  const white = "rgb(255, 255, 255)";
  expect(mobile).not.toBe(white);
  for (const width of [1024, 1023, 1440, 390]) {
    await page.setViewportSize({width, height: 844});
    const color = width >= 1024 ? white : mobile;
    await expect(header).toHaveCSS("background-color", color);
    await expect(page.locator(".app-frame")).toHaveCSS("background-color", color);
    await expect(page.locator('meta[name="theme-color"]')).toHaveAttribute("content", color);
    if (width >= 1024) {
      await expect(rail).toHaveCSS("background-color", "rgb(234, 240, 243)");
      await expect(rail.locator("button.active")).toHaveCSS("background-color", white);
    } else await expect(rail).toBeHidden();
  }
});

test("los cuatro idiomas de Ajustes caben y se pueden elegir con el texto al doble", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=settings");
  const selector = page.locator(".settings-language .ui-segmented");
  const languages = selector.getByRole("button");
  await expect(languages).toHaveText(["ES", "EN", "FR", "DE"]);
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await selector.scrollIntoViewIfNeeded();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  for (const language of await languages.all()) {
    expect(await language.evaluate(button => {
      const {width, height} = button.getBoundingClientRect();
      return width >= 44 && height >= 44 && button.scrollWidth <= button.clientWidth;
    })).toBe(true);
    await language.press("Enter");
    await expect(language).toBeFocused();
    await expect(language).toHaveAttribute("aria-pressed", "true");
    await expect(selector.locator('[aria-pressed="true"]')).toHaveCount(1);
    await expect.poll(() => page.locator("#app-section-title").evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  }
  await page.reload();
  await expect(selector.locator('[lang="de"]')).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("html")).toHaveAttribute("lang", "de");
});

test("Ajustes mantiene visible el destino del teclado cuando el detalle ocupa una columna", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  await openApp(page, "/?tab=settings");
  const index = page.locator('[data-settings-index-section="imports"]');
  await expect(page.locator('[data-settings-section="imports"]')).toBeVisible();
  await page.evaluate(() => {document.documentElement.style.fontSize = "32px";});
  await expect(index).toBeVisible();
  await index.press("Enter");
  const back = page.locator(".settings-back");
  await expect(page.locator(".settings-secondary-nav")).toBeHidden();
  await expect(back).toBeFocused();
  await expect(back).toBeInViewport({ratio: 1});
  await back.press("Enter");
  await expect(index).toBeFocused();
  await expect(index).toBeInViewport({ratio: 1});
  await page.setViewportSize({width: 320, height: 640});
  await page.locator('.settings-language [lang="de"]').press("Enter");
  await index.press("Enter");
  await expect(back).toBeFocused();
  await expect(back).toBeInViewport({ratio: 1});
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("las acciones de datos, seguridad y asistentes caben con texto ampliado", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.route("**/api/auth/passkeys/", route => route.fulfill({json: {
    enabled: true, encrypted: true, keys: [{id: 1, name: "Equipo de prueba", created_at: "2026-03-16T12:00:00Z"}],
  }}));
  await openApp(page, "/?tab=settings");
  await page.locator('.settings-language [lang="de"]').press("Enter");
  await page.evaluate(() => {document.documentElement.style.fontSize = "32px";});
  for (const [section, panel] of [
    ["data", ".recovery-panel .recovery-actions"],
    ["security", ".settings-passkey-item"],
    ["mcp", ".settings-mcp"],
  ]) {
    await page.locator(`[data-settings-index-section="${section}"]`).press("Enter");
    await expect(page.locator(panel).first()).toBeVisible();
    const actions = page.locator(".settings-detail-content > section:visible .ui-button:visible");
    await expect(actions.first()).toBeVisible();
    await expect.poll(() => actions.evaluateAll(buttons => buttons.every(button => {
      const {left, right} = button.getBoundingClientRect();
      return left >= 0 && right <= document.documentElement.clientWidth && button.scrollWidth <= button.clientWidth;
    }))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
    await page.locator(".settings-back").press("Enter");
  }
});

test("Clasificación separa el nombre de las acciones y mantiene el menú accesible al ampliar", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=settings&settings_section=classification");
  const rows = page.locator(".catalog-row");
  const child = page.locator(".catalog-row--child").last();
  await expect(child).toBeVisible();
  const separated = () => rows.evaluateAll(items => items.every(row => {
    const name = row.querySelector(".catalog-name")!.getBoundingClientRect();
    const actions = row.querySelector(".catalog-row-actions")!.getBoundingClientRect();
    return name.width > 0 && name.bottom <= actions.top && actions.right <= document.documentElement.clientWidth;
  }));
  const sort = page.locator(".catalog-view-actions .catalog-utility-button");
  await sort.press("Enter");
  await expect.poll(separated).toBe(true);
  await sort.press("Enter");
  await page.evaluate(() => {document.documentElement.style.fontSize = "32px";});
  await expect.poll(separated).toBe(true);
  const trigger = child.locator(".ui-overflow-menu__trigger");
  await trigger.evaluate(button => button.scrollIntoView({block: "center", behavior: "instant"}));
  await trigger.press("Enter");
  const menu = child.locator(".ui-overflow-menu__panel");
  await expect(menu).toBeInViewport({ratio: 1});
  await expect.poll(() => menu.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  const items = await menu.locator(".ui-overflow-menu__item:enabled").all();
  expect(items.length).toBeGreaterThan(1);
  const origin = await page.evaluate(() => window.scrollY);
  for (const item of items) {
    await page.keyboard.press("Tab");
    if (await menu.evaluate(panel => panel === document.activeElement)) await page.keyboard.press("Tab");
    await expect(item).toBeFocused();
    await expect(item).toBeInViewport({ratio: 1});
    expect(Math.abs(await page.evaluate(() => window.scrollY) - origin)).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();
  await expect(menu).toBeHidden();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
});

test("Ajustes conserva los avisos temporales al volver y reintenta sin invertir la privacidad", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/?tab=settings");
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "app.preferences.v1" && !sessionStorage.getItem("allow-write")) {
        throw new DOMException("Full", "QuotaExceededError");
      }
      write.call(this, key, value);
    };
  });
  const panel = page.locator(".settings-appearance");
  const privacy = panel.getByRole("switch");
  const retry = panel.getByRole("button", {name: /Reintentar/});
  await privacy.press("Space");
  await expect(panel.getByRole("alert")).toContainText("Importes ocultos");
  await page.getByRole("button", {name: "Resumen", exact: true}).first().click();
  await expect(page.locator(".dashboard-shell")).toBeVisible();
  await page.getByRole("button", {name: "Ajustes", exact: true}).first().click();
  await expect(privacy).toHaveAccessibleDescription(/Importes ocultos/);
  await expect(panel.getByRole("alert")).toHaveCount(0);
  await retry.click();
  await expect(privacy).toBeChecked();
  await expect(panel.getByRole("alert")).toHaveCount(1);
  await panel.getByRole("button", {name: "Basalt Oscuro"}).click();
  await expect(panel.getByRole("alert")).toContainText(/Importes ocultos.*tema/i);
  await panel.getByRole("button", {name: "English"}).click();
  await expect(panel.getByRole("switch")).toHaveAccessibleDescription(/hidden/i);
  await expect(panel.getByRole("status")).toHaveCount(0);
  await panel.getByRole("button", {name: "Español"}).click();
  await page.evaluate(() => sessionStorage.setItem("allow-write", "1"));
  await retry.press("Enter");
  await expect(privacy).toBeFocused();
  await expect(retry).toHaveCount(0);
  await expect(panel.getByRole("status")).toContainText("guardadas");
  await page.reload();
  await expect(privacy).toBeChecked();
  await expect(panel.getByRole("button", {name: "Basalt Oscuro"})).toHaveAttribute("aria-pressed", "true");
  await expect(retry).toHaveCount(0);
});

test("Ajustes legacy de Automatizaciones sin parámetros abre el índice @chromium-only", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=automations");
  await expect(page).toHaveURL(/tab=settings/);
  await expect(page.locator(".settings-index")).toBeVisible();
  await expect(page.getByRole("button", {name: /Clasificación/})).toBeVisible();
});

test("Borrar datos sin conexión elimina el borrador de reglas aunque Ajustes siga abierto", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 900});
  const route = "/?tab=settings&settings_section=classification&focus=new-rule";
  await openApp(page, route);
  const text = page.getByLabel("Texto a reconocer");
  await text.fill("Compra privada E2E");
  await text.press("Escape");
  const sections = page.getByRole("navigation", {name: "Secciones de ajustes"});
  await sections.getByRole("button", {name: /Datos y copias/}).click();
  const clear = page.getByRole("button", {name: "Borrar datos sin conexión"});
  await clear.evaluate(button => button.scrollIntoView({block: "center", behavior: "instant"}));
  await clear.click();
  const dialog = page.getByRole("dialog", {name: "¿Borrar datos sin conexión?"});
  await expect(dialog).toContainText("borradores de reglas");
  await dialog.getByRole("button", {name: "Borrar datos"}).click();
  const result = page.locator(".settings-offline-data").getByRole("status");
  await expect(result).toHaveText(/Datos sin conexión eliminados/);
  await expect(result).toBeInViewport({ratio: 1});
  await expect(clear).toBeFocused();
  await sections.getByRole("button", {name: /Clasificación/}).click();
  await sections.getByRole("button", {name: /Datos y copias/}).click();
  await expect(page.getByText(/Datos sin conexión eliminados/)).toHaveCount(0);
  await page.getByRole("navigation", {name: "Navegación principal de escritorio"}).getByRole("button", {name: "Resumen", exact: true}).click();
  await expect(page.getByRole("heading", {name: "Resumen"})).toBeVisible();
  await openApp(page, route);
  await expect(text).toHaveValue("");
});

test("Una confirmación larga conserva el motivo y el foco al ampliar la letra y al girar", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/?tab=settings&settings_section=data");
  const trigger = page.getByRole("button", {name: "Borrar datos sin conexión"});
  const dialog = page.getByRole("dialog", {name: "¿Borrar datos sin conexión?"});
  const cancel = dialog.getByRole("button", {name: "Cancelar"});
  const confirm = dialog.getByRole("button", {name: "Borrar datos", exact: true});
  await trigger.press("Enter");
  await expect(cancel).toBeFocused();
  await page.setViewportSize({width: 568, height: 320});
  await page.evaluate(() => document.documentElement.style.fontSize = "32px");
  await expect(cancel).toBeInViewport({ratio: 1});
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(trigger).toBeFocused();

  await page.setViewportSize({width: 320, height: 640});
  await trigger.press("Enter");
  const title = dialog.getByRole("heading");
  await expect(title).toBeFocused();
  await expect(title).toBeInViewport({ratio: 1});
  await page.keyboard.press("Enter");
  await expect(title).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(confirm).toBeFocused();
  await expect(confirm).toBeInViewport({ratio: 1});
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await expect(cancel).toBeInViewport({ratio: 1});
  await page.keyboard.press("Enter");
  await expect(trigger).toBeFocused();
  await expect(page.locator(".settings-offline-result")).toHaveCount(0);
});

test("la preview de desactivación conserva el foco con click de puntero @webkit-only", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 900});
  await openApp(page, "/?tab=settings&settings_section=classification");
  const categoryRow = page.locator('.catalog-row').filter({hasText: "Comida E2E"});
  const menuTrigger = categoryRow.getByRole("button", {name: "Acciones de Comida E2E"});
  await menuTrigger.click();

  const {promise: previewStarted, resolve: announcePreviewStarted} = Promise.withResolvers<void>();
  const {promise: previewResponse, resolve: releasePreview} = Promise.withResolvers<void>();
  await page.route("**/api/categories/3/preview-deactivate/", async (route) => {
    announcePreviewStarted();
    await previewResponse;
    await route.fulfill({json: {ok: true, impact: {transactions: 16, budgets: 0, rules: 0, imports: 0}}});
  });

  const deactivate = categoryRow.getByRole("button", {name: "Desactivar", exact: true});
  await deactivate.click();
  await previewStarted;
  const pending = categoryRow.getByRole("button", {name: "Calculando impacto"});
  await expect(pending).toBeFocused();
  await expect(pending).toHaveAttribute("aria-busy", "true");
  await expect(pending).toHaveAttribute("aria-disabled", "true");

  releasePreview();
  await expect(categoryRow.getByText("Desactivar «Comida E2E»?")).toBeVisible();
  await expect(menuTrigger).toBeFocused();
  await expect(categoryRow.getByText("16 movimientos · 0 presupuestos · 0 reglas · 0 importaciones")).toBeVisible();
});

test("Editar categorías conserva las favoritas y la jerarquía tras recargar", async ({page}) => {
  await openApp(page, "/?tab=settings&settings_section=classification");
  await page.getByRole("button", {name: "Marcar Ocio E2E como favorita"}).click();
  await expect(page.getByRole("button", {name: "Quitar Ocio E2E de favoritas"})).toBeVisible();
  await page.getByRole("button", {name: "Acciones de Ocio E2E"}).click();
  await page.getByRole("button", {name: "Editar", exact: true}).click();
  const editor = page.getByRole("dialog", {name: "Editar categoría"});
  await expect(editor.getByLabel("Principal")).toBeDisabled();
  await expect(editor.getByLabel("Tipo")).toBeDisabled();
  await editor.getByLabel("Nombre").fill("Ocio familiar");
  await editor.getByRole("button", {name: "Guardar categoría"}).click();
  await expect(editor).toBeHidden();
  await page.reload();
  await expect(page.getByRole("button", {name: "Quitar Ocio familiar de favoritas"})).toBeVisible();
  const child = page.locator('.catalog-group > [data-category-id="5"] + .catalog-group-children > [data-category-id="6"]');
  await expect(child.getByRole("button", {name: "Acciones de Salidas E2E"})).toBeVisible();
});

test("Fusionar categorías muestra el impacto y permite deshacerlo sin salir de Ajustes", async ({page}, testInfo) => {
  await page.setViewportSize({width: testInfo.project.name === "webkit" ? 375 : 1180, height: 800});
  await openApp(page, "/?tab=settings&settings_section=classification");
  const category = page.getByRole("button", {name: "Acciones de Salidas E2E"});
  await category.click();
  await page.getByRole("button", {name: "Fusionar con otra"}).click();
  const sheet = page.getByRole("dialog", {name: "Fusionar categorías"});
  await sheet.getByRole("combobox", {name: "Categoría de destino"}).selectOption({label: "Comida E2E"});
  await expect(sheet.getByRole("button", {name: "Confirmar fusión"})).toHaveCount(0);
  await sheet.getByRole("button", {name: "Ver impacto"}).click();
  await expect(sheet.locator("dl > div").filter({hasText: "Movimientos"}).locator("dd")).toHaveText("1");
  await sheet.getByRole("button", {name: "Confirmar fusión"}).click();
  await expect(sheet.getByText("Se fusionó Ocio E2E · Salidas E2E en Comida E2E.")).toBeVisible();
  await expect(page.locator('.catalog-row[data-category-id="6"]')).toHaveCount(0);
  await sheet.getByRole("button", {name: "Deshacer fusión"}).click();
  await expect(sheet.getByText("Fusión deshecha.")).toBeVisible();
  await sheet.getByRole("button", {name: "Listo"}).click();
  await expect(category).toBeVisible();
  await expect(page.locator('.catalog-row[data-category-id="6"]')).toContainText("1 movimiento");
  await category.click();
  await page.getByRole("button", {name: "Ver movimientos", exact: true}).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "transactions" && url.searchParams.get("category") === "6");
});

test("Ajustes en PC conserva el foco del índice y muestra el inicio de cada destino", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 650});
  await openApp(page, "/?tab=settings");
  const catalog = page.locator('[data-settings-section="classification"]');
  await catalog.press("Enter");
  await expect(page.locator(".catalog-tree")).toBeVisible();
  await page.setViewportSize({width: 390, height: 720});
  await expect(page.locator(".settings-back")).toBeFocused();
  await page.setViewportSize({width: 1280, height: 650});
  await expect(catalog).toBeFocused();
  await page.evaluate(() => window.scrollTo({top: 450, behavior: "instant"}));
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
  await page.locator('[data-settings-section="data"]').press("Enter");
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
});
