import type {Page, TestInfo} from "playwright/test";
import {expect, installPageErrorGuard, openApp, runAppSteps, test} from "./helpers";

const scenarioTimeout = 30_000;

async function verifySettingsDestinations(page: Page, testInfo: TestInfo, width: number) {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width, height: 900});
  await openApp(page, "/?tab=settings");

  const main = page.locator("#main-content");
  const settings = main.locator(".settings-view");
  const index = settings.locator(".settings-index");
  await expect(index.getByRole("heading", {name: "Apariencia"})).toBeVisible();
  await expect(index.getByRole("heading", {name: "Más ajustes"})).toBeVisible();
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
  await expect(index.getByRole("button", {name: /General/})).toHaveCount(0);
  await expect(index.getByRole("button", {name: /^Seguridad/})).toBeVisible();
  await expect(index.getByRole("button", {name: /MCP/})).toBeVisible();
  await expect(index.getByRole("switch", {name: "Ocultar importes"})).toHaveCount(1);
  await expect(index.getByRole("button", {name: /Clasificación/})).toBeVisible();
  await expect(index.getByRole("button", {name: /Importación/})).toBeVisible();
  await expect(index.getByRole("button", {name: /Datos y copias/})).toBeVisible();
  await expect(settings.locator('input[type="file"]')).toHaveCount(0);
  await expect(settings.getByLabel("Porcentaje")).toHaveCount(0);

  const rootGeometry = await page.evaluate(() => ({
    documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(rootGeometry.documentWidth).toBeLessThanOrEqual(rootGeometry.viewportWidth);
  if (width === 390 || width === 1440) {
    await page.waitForTimeout(220);
    await page.screenshot({path: testInfo.outputPath("settings-index-" + width + ".png"), fullPage: true});
  }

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

  await index.getByRole("button", {name: /Clasificación/}).click();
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
  if (width === 390 || width === 1440) {
    await page.waitForTimeout(220);
    await page.screenshot({path: testInfo.outputPath("settings-categories-" + width + ".png"), fullPage: true});
  }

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
  const rulesGeometry = await page.evaluate(() => ({
    documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(rulesGeometry.documentWidth).toBeLessThanOrEqual(rulesGeometry.viewportWidth);
  if (width === 390 || width === 1440) {
    await page.waitForTimeout(220);
    await page.screenshot({path: testInfo.outputPath("settings-rules-" + width + ".png"), fullPage: true});
  }

  const newRule = settings.getByRole("button", {name: "Nueva regla"});
  await newRule.click();
  const ruleDescription = settings.getByLabel("Texto a reconocer");
  await ruleDescription.fill("Borrador de regla E2E");
  await page.keyboard.press("Escape");
  await expect(newRule).toBeFocused();

  await settings.getByRole("button", {name: "Volver a Ajustes"}).click();
  await expect(settings.locator(".settings-index")).toBeVisible();
  await expect(settings.locator('.settings-index-link[data-settings-index-section="classification"]')).toBeFocused();
  await index.getByRole("button", {name: /Clasificación/}).click();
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

  await settings.getByRole("button", {name: "Volver a Ajustes"}).click();
  await expect(settings.locator(".settings-index")).toBeVisible();

  await settings.locator(".settings-index").getByRole("button", {name: /Importación/}).click();
  await expect(settings.getByRole("button", {name: "Nuevo perfil"})).toBeVisible();
  await expect(settings.locator('input[type="file"]')).toHaveCount(0);
  const importsGeometry = await page.evaluate(() => ({
    documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
    viewportWidth: document.documentElement.clientWidth,
  }));
  expect(importsGeometry.documentWidth).toBeLessThanOrEqual(importsGeometry.viewportWidth);
  if (width === 390 || width === 1440) {
    await page.waitForTimeout(220);
    await page.screenshot({path: testInfo.outputPath("settings-import-profiles-" + width + ".png"), fullPage: true});
  }
  const importSection = settings.getByRole("region", {name: "Importación"});
  await importSection.getByRole("button", {name: "Nuevo perfil"}).click();
  const profileName = importSection.getByLabel("Nombre");
  await profileName.fill("Perfil borrador E2E");
  await page.keyboard.press("Escape");
  await settings.getByRole("button", {name: "Volver a Ajustes"}).click();
  await settings.locator(".settings-index").getByRole("button", {name: /Importación/}).click();
  await importSection.getByRole("button", {name: "Nuevo perfil"}).click();
  await expect(profileName).toHaveValue("Perfil borrador E2E");

  assertNoPageErrors();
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
  await page.getByRole("navigation", {name: "Secciones de ajustes"}).getByRole("button", {name: /Datos y copias/}).click();
  await page.getByRole("button", {name: "Borrar datos sin conexión"}).click();
  const dialog = page.getByRole("dialog", {name: "¿Borrar datos sin conexión?"});
  await expect(dialog).toContainText("borradores de reglas");
  await dialog.getByRole("button", {name: "Borrar datos"}).click();
  await expect(page.getByText(/Datos sin conexión eliminados/)).toBeVisible();
  await page.getByRole("navigation", {name: "Navegación principal de escritorio"}).getByRole("button", {name: "Resumen", exact: true}).click();
  await expect(page.getByRole("heading", {name: "Resumen"})).toBeVisible();
  await openApp(page, route);
  await expect(text).toHaveValue("");
});

test("la preview de desactivación conserva el foco con click de puntero @webkit-only", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 900});
  await openApp(page, "/?tab=settings&settings_section=classification");
  const categoryRow = page.locator('.catalog-row').filter({hasText: "Comida E2E"});
  const menuTrigger = categoryRow.getByRole("button", {name: "Acciones de Comida E2E"});
  await menuTrigger.click();

  let releasePreview!: () => void;
  let announcePreviewStarted!: () => void;
  const previewStarted = new Promise<void>((resolve) => {announcePreviewStarted = resolve;});
  const previewResponse = new Promise<void>((resolve) => {releasePreview = resolve;});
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
  const clean = installPageErrorGuard(page);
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
  await expect(page.getByRole("button", {name: "Acciones de Salidas E2E"})).toBeVisible();
  clean();
});

test("Fusionar categorías muestra el impacto y permite deshacerlo sin salir de Ajustes", async ({page}, testInfo) => {
  const clean = installPageErrorGuard(page);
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
  clean();
});
