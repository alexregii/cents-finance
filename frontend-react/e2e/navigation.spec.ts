import type {Browser, Page, TestInfo} from "playwright/test";
import {expect, installPageErrorGuard, openApp, openCreation, replaceControlledInput, runAppSteps, test} from "./helpers";

const scenarioTimeout = 30_000;
const authTestMode = process.env.E2E_AUTH_MODE === "1" || process.env.E2E_AUTH_TEST_MODE === "1";

async function loginAsE2eOperator(page: Page) {
  if (!authTestMode) return;
  await page.goto("/");
  await expect(page.getByRole("heading", {name: "Inicia sesión"})).toBeVisible();
  await page.getByLabel("Usuario").fill("e2e-operator");
  await page.getByLabel("Contraseña").fill("E2E-only-test-password-2026!");
  await page.getByRole("button", {name: "Entrar"}).click();
  await expect(page.getByRole("heading", {name: "Resumen"})).toBeVisible();
}

async function runNavigationSteps(
  browser: Browser,
  testInfo: TestInfo,
  steps: ReadonlyArray<{title: string; run: (page: Page) => Promise<void>}>,
) {
  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page), {defaultTimeoutMs: scenarioTimeout});
}

test("la navegación compartida conserva foco, historial y confirmaciones", async ({browser}, testInfo) => {
  await runNavigationSteps(browser, testInfo, [
    {
      title: "la hoja Más navega en móvil y devuelve el foco al cerrarse",
      run: async (page) => {
        const assertNoPageErrors = installPageErrorGuard(page);
        await page.setViewportSize({width: 390, height: 844});
        await loginAsE2eOperator(page);
        await openApp(page);

        const more = page.locator(".bottom-nav").getByRole("button", {name: "Más"});
        await more.click();
        const sheet = page.getByRole("dialog", {name: "Más secciones"});
        await expect(sheet).toBeVisible();
        await expect(sheet.getByRole("button", {name: "Ocultar importes"})).toHaveAttribute("aria-pressed", "false");
        await expect(sheet.locator('a[href="/exportar/excel/"]')).toHaveCount(0);
        await expect(page.locator(".app-header").getByRole("button", {name: /Ocultar importes|Mostrar importes/})).toHaveCount(0);
        await page.keyboard.press("Escape");
        await expect(sheet).toBeHidden();
        await expect(more).toBeFocused();

        await more.click();
        await sheet.getByRole("button", {name: "Ajustes"}).click();
        await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
        await expect(page).toHaveURL((url) => url.pathname === "/" && url.searchParams.get("tab") === "settings");
        await page.getByRole("button", {name: /^Datos y copias/}).click();
        await expect(page.getByRole("link", {name: "Excel", exact: true})).toHaveAttribute("href", "/exportar/excel/");
        await expect(page.getByRole("link", {name: "Exportación portable"})).toHaveAttribute("href", "/api/recovery/export/");
        await expect(page.getByRole("button", {name: "Crear copia ahora"})).toBeVisible();
        await expect(page.getByRole("region", {name: "Restaurar una copia"})).toHaveCount(0);
        await expect(page.getByText("La restauración no está en curso.")).toHaveCount(0);
        await expect(page.locator('a[href="/exportar/excel/"]')).toHaveCount(1);

        await page.setViewportSize({width: 1280, height: 900});
        await openApp(page, "/?tab=settings");
        const rail = page.locator(".desktop-rail");
        await expect(rail.getByRole("button", {name: "Ocultar importes"})).toHaveCount(0);
        await expect(page.getByRole("switch", {name: "Ocultar importes"})).toHaveAttribute("aria-checked", "false");
        await expect(rail.locator('a[href="/exportar/excel/"]')).toHaveCount(0);
        await page.getByRole("button", {name: /^Datos y copias/}).click();
        await expect(page.getByRole("link", {name: "Excel", exact: true})).toHaveAttribute("href", "/exportar/excel/");
        assertNoPageErrors();
      },
    },
    {
      title: "el historial del navegador recorre las secciones operativas",
      run: async (page) => {
        const assertNoPageErrors = installPageErrorGuard(page);
        await page.setViewportSize({width: 1280, height: 900});
        await loginAsE2eOperator(page);
        await openApp(page);
        const navigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"});

        await navigation.getByRole("button", {name: "Movimientos", exact: true}).click();
        await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
        await expect(page.getByRole("heading", {name: "Añadir ingreso o gasto"})).toBeHidden();
        await page.goBack();
        await expect(page.getByRole("heading", {name: "Resumen", exact: true})).toBeVisible();
        await page.goForward();
        await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
        await expect(page.getByRole("heading", {name: "Añadir ingreso o gasto"})).toBeHidden();
        assertNoPageErrors();
      },
    },
    {
      title: "la confirmación de datos sin conexión devuelve el foco a su disparador",
      run: async (page) => {
        const assertNoPageErrors = installPageErrorGuard(page);
        await loginAsE2eOperator(page);
        await openApp(page, "/?tab=settings");
        await page.getByRole("button", {name: /^Datos y copias/}).click();
        const trigger = page.getByRole("button", {name: "Borrar datos sin conexión"});
        await trigger.click();
        const dialog = page.getByRole("dialog", {name: "¿Borrar datos sin conexión?"});
        await expect(dialog).toBeVisible();
        await dialog.getByRole("button", {name: "Cancelar"}).click();
        await expect(dialog).toBeHidden();
        await expect(trigger).toBeFocused();
        assertNoPageErrors();
      },
    },
  ]);
});

test("el alias de Automatizaciones conserva focus y rule al abrir Ajustes @webkit-only", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 1280, height: 900});
  await loginAsE2eOperator(page);
  await page.route("**/api/category-rules/", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({rules: [{
      id: 27,
      description: "SUPERMERCADO E2E",
      kind: "expense",
      category: {id: 3, name: "comida", display_name: "Comida", kind: "expense"},
      active: true,
      updated_at: "2026-10-06T00:00:00Z",
      priority: 100,
      match_mode: "contains",
      account: null,
      amount_min: null,
      amount_max: null,
      last_tested_at: "",
      last_test_result: {},
      application_count: 0,
    }]})});
  });
  await openApp(page, "/?tab=automations&focus=new-rule&rule=27");
  await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "settings" && url.searchParams.get("focus") === "new-rule" && url.searchParams.get("rule") === "27");
  await expect(page.getByRole("textbox", {name: "Texto a reconocer"})).toBeFocused();
  assertNoPageErrors();
});

test("el detalle de cuenta reconcilia un extracto y conserva su salto al ledger @chromium-only", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await loginAsE2eOperator(page);
  const bootstrap = await page.request.get("/api/bootstrap/");
  const account = (await bootstrap.json()).accounts.find((item: {name: string}) => item.name === "Cuenta diaria E2E");

  await openApp(page, `/?tab=accounts&account=${account.id}`);
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E", exact: true})).toBeVisible();
  await expect(page.getByText("Movimientos recientes")).toBeVisible();
  await replaceControlledInput(page.getByLabel("Fecha del extracto"), "2026-07-16");
  await replaceControlledInput(page.getByLabel("Saldo según el extracto"), "0.00");
  await page.getByRole("button", {name: "Comprobar saldo"}).click();
  await expect(page.getByText("Hay una diferencia pendiente de revisar.")).toBeVisible();
  await page.getByRole("button", {name: "Ver movimientos"}).click();
  await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
  await expect(page).toHaveURL((url) => url.searchParams.get("account") === String(account.id));
  await page.goBack();
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E", exact: true})).toBeVisible();
  assertNoPageErrors();
});

test("la diferencia de cierre bancario abre los movimientos de la cuenta y del día", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await loginAsE2eOperator(page);
  const bootstrap = await page.request.get("/api/bootstrap/");
  const account = (await bootstrap.json()).accounts.find((item: {name: string}) => item.name === "Cuenta diaria E2E");
  const response = await page.request.get(`/api/accounts/${account.id}/`);
  const {first_difference: discrepancy} = (await response.json()).bank_daily_reconciliation;
  expect(discrepancy.difference).toBe(-12.5);

  await openApp(page, `/?tab=accounts&account=${account.id}`);
  const comparison = page.getByRole("region", {name: "Comparación de cierres bancarios"});
  await expect(comparison.getByText(/Primera diferencia comprobable/)).toBeVisible();
  await expect(comparison.getByLabel(/Diferencia bancaria:.*12,50/)).toBeVisible();
  const ledgerResponse = page.waitForResponse((item) => {
    const {pathname, searchParams} = new URL(item.url());
    return pathname === "/api/transactions/" && searchParams.get("account") === String(account.id)
      && searchParams.get("date_from") === discrepancy.date && searchParams.get("date_to") === discrepancy.date;
  });
  await comparison.getByRole("button", {name: "Revisar movimientos del día"}).click();
  await expect(page).toHaveURL((url) =>
    url.searchParams.get("tab") === "transactions" &&
    url.searchParams.get("account") === String(account.id) &&
    url.searchParams.get("date_from") === discrepancy.date &&
    url.searchParams.get("date_to") === discrepancy.date,
  );
  expect((await ledgerResponse).ok()).toBeTruthy();
  assertNoPageErrors();
});

test("el menú permanece en su sitio y las ayudas del lateral se pueden descartar", async ({page}, info) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 1280, height: 720});
  await openApp(page);
  const rail = page.locator(".desktop-rail");
  const toggle = rail.getByRole("button", {name: /barra lateral/});
  const logout = rail.getByRole("button", {name: "Cerrar sesión"});
  const review = rail.getByRole("button", {name: "Revisión", exact: true});
  const hint = rail.locator(".rail-hint");
  await expect(rail).toHaveCSS("width", "208px");
  const origin = await toggle.boundingBox();
  const row = await review.boundingBox();
  expect(origin).toMatchObject({width: 44, height: 44});
  expect((await logout.boundingBox())!.y).toBeGreaterThan(600);
  await toggle.hover();
  await expect(hint).toHaveText("Contraer barra lateral");
  await expect(hint).toBeVisible();
  await hint.hover();
  await expect(hint).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(hint).toHaveCount(0);
  await toggle.click();
  await expect(toggle).toBeFocused();
  await expect(toggle).toHaveAccessibleName("Expandir barra lateral");
  await expect(rail).toHaveCSS("width", "68px");
  expect(await toggle.boundingBox()).toEqual(origin);
  expect((await review.boundingBox())!.y).toBe(row!.y);
  await page.keyboard.press("Tab");
  await expect(hint).toHaveText("Resumen");
  await page.keyboard.press("Escape");
  await expect(hint).toHaveCount(0);
  await review.click();
  await expect(page.locator(".review-page")).toBeVisible();
  await expect(rail.getByRole("button", {name: "Añadir movimiento"})).toBeVisible();
  await expect(rail.locator(".nav-count")).toHaveCount(0);
  await logout.hover();
  await expect(hint).toHaveText("Cerrar sesión");
  await expect(hint).toBeVisible();
  await page.screenshot({path: info.outputPath("rail-collapsed.png"), animations: "disabled"});
  await page.setViewportSize({width: 1024, height: 470});
  await logout.scrollIntoViewIfNeeded();
  await expect(logout).toBeInViewport({ratio: 1});
  await toggle.click();
  await expect(rail).toHaveCSS("width", "208px");
  await expect(toggle).toBeFocused();
  assertNoPageErrors();
});

test("Añadir al plan muestra las opciones aunque se esté leyendo el calendario", async ({page}) => {
  for (const width of [375, 1280]) {
    await page.setViewportSize({width, height: 720});
    await openApp(page, "/?tab=planning");
    await page.locator(".planning-calendar-month").scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);
    await openCreation(page, "Añadir al plan");
    const choice = page.getByRole("group", {name: "¿Qué quieres añadir?"});
    await expect(choice).toBeInViewport({ratio: 1});
    expect((await choice.boundingBox())!.y).toBeGreaterThanOrEqual((await page.locator(".app-header").boundingBox())!.height);
    await expect(choice.getByRole("button", {name: "Presupuesto", exact: true})).toBeFocused();
    await expect(choice.getByRole("button", {name: "Meta de ahorro", exact: true})).toBeVisible();
  }
});
