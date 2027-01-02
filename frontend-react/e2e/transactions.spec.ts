import type {Locator, Page, TestInfo} from "playwright/test";
import {expectBusyButtonFocused} from "./dialog-helpers";
import {expect, openApp, openCreation, replaceControlledInput, appStep, test, toggleAmounts, waitForAppRefresh} from "./helpers";

const scenarioTimeout = 45_000;

type TransactionScope = "chromium" | "webkit" | "critical-webkit";

function addTransactionStep(scope: TransactionScope, title: string, run: (page: Page, testInfo: TestInfo) => Promise<void>) {
  const group = {
    chromium: "Movimientos conserva edición, reapertura y flujos críticos @chromium-only",
    webkit: "Movimientos conserva búsqueda, paginación, foco y selección @webkit-only",
    "critical-webkit": "Movimientos conserva privacidad, selección y adjuntos @webkit-only",
  }[scope];
  test(`${group} — ${title}`, scope === "critical-webkit" ? {tag: "@app-critical"} : {}, appStep(scenarioTimeout, run));
}

const ledgerRows = (page: Page) => page.locator(".ui-statement-ledger__row");

async function togglePrivacyPreservingPageAnchor(page: Page, anchor: Locator, heading: Locator, assertAmounts: (privacyMode: boolean) => Promise<void>) {
  await anchor.evaluate((element) => element.focus({preventScroll: true}));
  await page.evaluate(() => window.scrollTo(0, Math.min(120, Math.max(0, document.documentElement.scrollHeight - innerHeight))));
  await expect(anchor).toBeFocused();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const headingTopBefore = (await heading.boundingBox())?.y;
  expect(headingTopBefore).not.toBeUndefined();

  for (const privacyMode of [true, false]) {
    await toggleAmounts(page, privacyMode);
    await expect(anchor).toBeFocused();
    if (privacyMode) await expect(page.locator(".app-frame")).toHaveClass(/is-privacy-mode/);
    else await expect(page.locator(".app-frame")).not.toHaveClass(/is-privacy-mode/);
    await assertAmounts(privacyMode);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);
    const documentGeometry = await page.evaluate(() => ({
      clientWidth: document.documentElement.clientWidth,
      scrollWidth: document.documentElement.scrollWidth,
    }));
    expect(documentGeometry.scrollWidth).toBeLessThanOrEqual(documentGeometry.clientWidth + 1);
  }
}

async function openRowActions(row: Locator) {
  const toggle = row.getByRole("button", {name: /^Acciones para/});
  if (await toggle.getAttribute("aria-expanded") !== "true") await toggle.click();
}

const ledgerMenu = (page: Page) => page.getByRole("button", {name: "Más opciones de movimientos"});

async function selectRows(page: Page) {
  await ledgerMenu(page).click();
  await page.getByRole("button", {name: "Seleccionar", exact: true}).click();
}

addTransactionStep("chromium", "guarda y restablece los filtros avanzados sin duplicar la limpieza", async (page) => {
  await page.setViewportSize({width: 375, height: 667});
  await openApp(page, "/?tab=transactions");
  await expect(ledgerRows(page).first()).toBeVisible();
  await page.getByRole("button", {name: "Filtros", exact: true}).click();
  const filters = page.getByRole("dialog", {name: "Filtros"});
  await expect(filters.getByLabel("Origen")).toBeVisible();
  await expect(filters.getByLabel("Concepto exacto")).toBeVisible();
  await filters.getByRole("checkbox", {name: "Solo con adjuntos"}).check();
  const apply = filters.getByRole("button", {name: "Aplicar filtros"});
  await expect(apply).toBeInViewport();
  await filters.getByLabel("Origen").selectOption("manual");
  await filters.getByLabel("Concepto exacto").fill("Compra con adjuntos E2E");
  await expect(filters.getByRole("combobox", {name: "Reembolsos", exact: true})).toHaveAccessibleDescription(/rango personalizado/);
  await apply.click();
  await expect(ledgerRows(page)).toHaveCount(1);
  await expect(page.locator("[data-transaction-count]")).toHaveText("1 resultado en el registro");
  await expect(page.getByRole("button", {name: "Filtros, 3 aplicados"})).toBeVisible();

  const openViews = async () => {
    await ledgerMenu(page).click();
    await page.getByRole("dialog").getByRole("button", {name: "Vistas guardadas"}).click();
  };
  await openViews();
  await page.getByRole("button", {name: "Guardar filtros actuales"}).click();
  const name = "MovimientosConAdjuntosDelComercioDeConfianza".repeat(2).slice(0, 60);
  await page.getByLabel("Nombre de la vista").fill(name);
  await page.getByRole("button", {name: "Guardar vista", exact: true}).click();
  await expect(page.getByText("Vista guardada.", {exact: true})).toBeInViewport();
  const clear = page.getByRole("button", {name: "Limpiar", exact: true});
  await clear.click();
  await expect(ledgerRows(page).nth(1)).toBeVisible();
  await openViews();
  const menu = page.getByRole("dialog", {name: "Vistas guardadas"});
  expect(await menu.evaluate((dialog) => dialog.scrollWidth <= dialog.clientWidth + 1)).toBe(true);
  await menu.getByRole("button", {name, exact: true}).click();
  await page.waitForURL((url) => url.searchParams.get("source") === "manual" &&
    url.searchParams.get("has_attachment") === "1" && url.searchParams.get("exact_description") === "Compra con adjuntos E2E");
  await expect(ledgerRows(page)).toHaveCount(1);
  await page.getByRole("button", {name: "Filtros, 3 aplicados"}).click();
  await filters.getByLabel("Concepto exacto").fill("Sin resultados E2E");
  await apply.click();
  await expect(page.getByRole("heading", {name: "No hay movimientos para mostrar."})).toBeVisible();
  await expect(page.getByRole("button", {name: "Limpiar filtros", exact: true})).toHaveCount(0);
  await clear.click();
  await expect(ledgerRows(page).nth(1)).toBeVisible();
  expect([...new URL(page.url()).searchParams.keys()]).toEqual(["tab"]);
});

addTransactionStep("chromium", "prepara una regla desde el detalle sin exponer el concepto ni guardarla automáticamente", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  const writes: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().includes("/api/category-rules/")) writes.push(request.url());
  });
  await openApp(page, "/?tab=transactions");
  const description = "Compra con adjuntos E2E";
  const row = ledgerRows(page).filter({hasText: description});
  await openRowActions(row);
  await row.getByRole("button", {name: "Crear regla para " + description}).click();
  await expect(page.getByLabel("Texto a reconocer")).toHaveValue(description);
  await expect(page.getByRole("combobox", {name: "Categoría", exact: true})).toHaveValue(/\d+/);
  expect(new URL(page.url()).searchParams.get("focus")).toBe("new-rule");
  expect(decodeURIComponent(page.url())).not.toContain("Compra");
  expect(writes).toEqual([]);
});

addTransactionStep("critical-webkit", "valida los céntimos en el editor compacto y respeta la privacidad de las cuentas", async (page) => {
  await page.setViewportSize({width: 375, height: 667});
  await openApp(page, "/?tab=transactions");
  const row = ledgerRows(page).filter({hasText: "Compra con adjuntos E2E"});
  await openRowActions(row);
  const edit = row.getByRole("button", {name: "Editar Compra con adjuntos E2E"});
  await edit.click();
  const dialog = page.getByRole("dialog", {name: "Editar movimiento"});
  const accounts = dialog.getByRole("combobox", {name: "Cuenta", exact: true});
  await expect(accounts).toContainText(/\d+,\d\d\s*€/);
  const amount = dialog.getByRole("textbox", {name: /^Importe/});
  await amount.fill("24.759");
  await dialog.getByRole("button", {name: "Guardar cambios"}).click();
  await expect(amount).toBeFocused();
  await expect(amount).toHaveAccessibleDescription(/dos decimales/);
  await expect(amount).toBeInViewport();
  await expect(dialog.getByLabel("Concepto")).toHaveValue("Compra con adjuntos E2E");
  await page.keyboard.press("Escape");
  await toggleAmounts(page, true);
  await openRowActions(row);
  await edit.click();
  await expect(accounts).toContainText("Cuenta diaria E2E");
  await expect(accounts).not.toContainText(/\d+,\d\d\s*€/);
  await dialog.getByRole("button", {name: "Distribuir categorías"}).click();
  const firstPart = dialog.getByLabel("Categoría de la partida 1");
  await expect(firstPart).toBeFocused();
  await expect(dialog.locator(".transaction-allocation-editor__total").getByLabel("Importe oculto")).toHaveCount(2);
  await dialog.getByRole("button", {name: "Añadir partida"}).click();
  await expect(dialog.getByLabel("Categoría de la partida 2")).toBeFocused();
  await dialog.getByRole("button", {name: "Quitar partida 2"}).click();
  await expect(firstPart).toBeFocused();
  await page.keyboard.press("Escape");
});

addTransactionStep("chromium", "crea y edita un movimiento manual", async (page) => {
  await openApp(page, "/?tab=transactions");

  await openCreation(page, "Añadir movimiento");
  const manualPanel = page.locator(".composer-panel").first();
  const form = manualPanel.locator("form");
  await form.getByRole("textbox", {name: "Importe", exact: true}).pressSequentially("2,80");
  await expect(form.getByLabel("Importe", {exact: true})).toHaveValue("2.80");
  await form.getByLabel("Fecha").fill("2025-01-15");
  await replaceControlledInput(form.getByLabel("Concepto"), "Movimiento manual E2E creado");
  await form.getByRole("combobox", {name: "Categoría", exact: true}).selectOption({label: "Comida E2E"});
  const createRefresh = waitForAppRefresh(page);
  await form.getByRole("button", {name: "Guardar movimiento"}).click();
  await expect(page.getByText("Movimiento creado.")).toBeVisible();
  await createRefresh;

  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await replaceControlledInput(search, "Movimiento manual E2E creado");
  const row = ledgerRows(page).filter({hasText: "Movimiento manual E2E creado"});
  await expect(row).toBeVisible();

  await openRowActions(row);
  await row.getByRole("button", {name: "Editar Movimiento manual E2E creado"}).click();
  const description = form.getByLabel("Concepto");
  await replaceControlledInput(description, "Movimiento manual E2E editado");
  await expect(form.locator("summary")).toHaveCount(0);
  await form.locator('input[type="file"]').setInputFiles({
    name: "ticket-editado.pdf", mimeType: "application/pdf", buffer: Buffer.from("%PDF-1.4\n%%EOF"),
  });
  const updateResponse = page.waitForResponse((response) => response.url().includes("/api/transactions/") && response.request().method() === "PATCH");
  const updateRefresh = waitForAppRefresh(page);
  await form.getByRole("button", {name: "Guardar cambios"}).click();
  const updatePayload = await (await updateResponse).json() as {transaction?: {description?: string}};
  expect(updatePayload.transaction?.description).toBe("Movimiento manual E2E editado");
  await expect(page.getByText("Movimiento actualizado.")).toBeVisible();
  await updateRefresh;
  await replaceControlledInput(search, "Movimiento manual E2E editado");
  const editedRow = ledgerRows(page).filter({hasText: "Movimiento manual E2E editado"});
  await expect(editedRow).toBeVisible();
  await openRowActions(editedRow);
  await editedRow.getByRole("button", {name: "Ver adjuntos de Movimiento manual E2E editado"}).click();
  await expect(page.getByRole("link", {name: "ticket-editado.pdf"})).toBeVisible();
});

addTransactionStep("chromium", "reabre y reconfirma una compra bancaria repartida conservando sus partidas", async (page) => {
  const description = "Compra bancaria confirmable E2E";
  await openApp(page, "/?tab=review");
  const bankId = await page.evaluate(async (name) => {
    const response = await fetch("/api/bank-review/", {cache: "no-store"});
    const payload = await response.json();
    return payload.rows.find((row: {description: string}) => row.description === name)?.id as number | undefined;
  }, description);
  expect(bankId).toBeDefined();
  const reviewRow = page.locator(`[data-review-item="bank:${bankId}"]`);
  await expect(reviewRow).toBeVisible();
  await reviewRow.getByRole("button", {name: "Importar movimiento"}).click();
  await expect(reviewRow).toHaveCount(0);

  await openApp(page, `/?tab=transactions&q=${encodeURIComponent(description)}`);
  const row = ledgerRows(page).filter({hasText: description});
  await expect(row).toBeVisible();
  const readPurchase = () => page.evaluate(async (query) => {
    const response = await fetch(`/api/transactions/?q=${encodeURIComponent(query)}`, {cache: "no-store"});
    return response.json();
  }, description);
  const original = await readPurchase();
  expect(original.count).toBe(1);
  const transactionId = original.results[0].id;
  const balanceBeforeReopen = await page.evaluate(async () => (await (await fetch("/api/bootstrap/", {cache: "no-store"})).json()).metrics.total_balance);

  await openRowActions(row);
  await row.getByRole("button", {name: `Distribuir categorías ${description}`}).click();
  const allocationForm = page.locator("form.transaction-allocation-form");
  await allocationForm.getByLabel("Importe de la partida 1").fill("7.50");
  await allocationForm.getByRole("button", {name: "Añadir partida"}).click();
  await allocationForm.getByLabel("Categoría de la partida 2").selectOption({label: "Ocio E2E · Salidas E2E"});
  await allocationForm.getByLabel("Importe de la partida 2").fill("5.00");
  await allocationForm.getByRole("button", {name: "Guardar partidas"}).click();
  await expect(allocationForm).toBeHidden();
  const split = await readPurchase();
  expect(split.count).toBe(1);
  expect(split.results[0].id).toBe(transactionId);
  expect(split.results[0].allocations.map((part: {amount: number}) => part.amount)).toEqual([7.5, 5]);

  await openRowActions(row);
  await row.getByRole("button", {name: `Reabrir ${description}`}).click();
  await expect(row).toHaveCount(0);
  const balanceWhileReopened = await page.evaluate(async () => (await (await fetch("/api/bootstrap/", {cache: "no-store"})).json()).metrics.total_balance);
  expect(balanceWhileReopened).toBeCloseTo(balanceBeforeReopen + 12.5, 2);

  await openApp(page, "/?tab=review");
  const reopened = page.locator(`[data-review-item="bank:${bankId}"]`);
  await reopened.getByRole("button", {name: "Más detalles"}).click();
  await expect(reopened).toContainText("Reparto existente");
  await expect(reopened).toContainText("Comida E2E");
  await expect(reopened).toContainText("Ocio E2E · Salidas E2E");
  await reopened.getByRole("button", {name: /Cerrar detalles/}).click();
  const reconfirm = reopened.getByRole("button", {name: /Reconfirmar reparto/});
  await expect(reconfirm).toBeVisible();
  await expect(reopened).toContainText("Reparto");
  await reconfirm.click();
  await expect(reopened).toHaveCount(0);

  const restored = await readPurchase();
  expect(restored.count).toBe(1);
  expect(restored.results[0].id).toBe(transactionId);
  expect(restored.results[0].allocation_revision).toBe(split.results[0].allocation_revision);
  expect(restored.results[0].allocations.map((part: {amount: number}) => part.amount)).toEqual([7.5, 5]);
  const balanceAfterReconfirm = await page.evaluate(async () => (await (await fetch("/api/bootstrap/", {cache: "no-store"})).json()).metrics.total_balance);
  expect(balanceAfterReconfirm).toBe(balanceBeforeReopen);
});

const formFocusScenarios = [
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: false},
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: true},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: true},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: false},
] as const;
for (const {viewport, reducedMotion} of formFocusScenarios) {
    addTransactionStep("webkit", `el formulario de traspaso conserva el foco pendiente en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
      let bootstrapPayloadPromise: Promise<{accounts: Array<Record<string, unknown>>; [key: string]: unknown}> | undefined;
      let transferRequests = 0;
      const {promise: transferGate, resolve: releaseFirstTransfer} = Promise.withResolvers<void>();
      const {promise: firstTransferStarted, resolve: markFirstTransferStarted} = Promise.withResolvers<void>();
      await page.route("**/api/bootstrap/", async (route) => {
        bootstrapPayloadPromise ||= route.fetch().then((response) => response.json()) as Promise<{accounts: Array<Record<string, unknown>>; [key: string]: unknown}>;
        const payload = structuredClone(await bootstrapPayloadPromise);
        const firstAccount = payload.accounts[0];
        if (!firstAccount) throw new Error("La fixture de Traspasos necesita una cuenta de origen.");
        if (payload.accounts.length < 2) payload.accounts.push({...firstAccount, id: 999, name: "Cuenta destino E2E", kind: "savings", kind_display: "Cuenta de ahorro", bank_link: null});
        await route.fulfill({json: payload});
      });
      await page.route("**/api/transfers/", async (route) => {
        transferRequests += 1;
        if (transferRequests === 1) {
          markFirstTransferStarted();
          await transferGate;
          await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Traspaso temporalmente no disponible."})});
          return;
        }
        await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, transactions: []})});
      });

      try {
        await openApp(page, "/?tab=transactions");
        const header = page.locator(".app-header");
        const trigger = ledgerMenu(page);
        await expect(trigger).toBeVisible();
        const titleBox = (await header.getByRole("heading", {name: "Movimientos", exact: true}).boundingBox())!;
        const triggerBox = (await trigger.boundingBox())!;
        expect(Math.abs(titleBox.y + titleBox.height / 2 - triggerBox.y - triggerBox.height / 2)).toBeLessThan(3);
        expect(triggerBox.x).toBeGreaterThan(titleBox.x + titleBox.width);
        expect(triggerBox.x + triggerBox.width).toBeLessThanOrEqual(viewport.width);
        await trigger.click();
        await page.getByRole("button", {name: "Registrar traspaso", exact: true}).click();
        const form = page.getByRole("dialog", {name: "Nuevo traspaso"}).locator("form");
        const target = form.getByLabel("Destino");
        if (!await target.inputValue()) await target.selectOption({index: 1});
        await form.getByLabel("Importe").fill("42");
        await form.getByLabel("Fecha").fill("2026-09-30");
        await form.getByLabel("Concepto").fill("Traspaso estable E2E");
        const submit = form.locator("button[type=submit]");
        await submit.scrollIntoViewIfNeeded();
        await submit.focus();
        const scrollBefore = await page.evaluate(() => window.scrollY);
        const submitTop = (await submit.boundingBox())?.y;
        expect(submitTop).not.toBeUndefined();
        await submit.press("Enter");
        await firstTransferStarted;
        await expect(form).toHaveAttribute("aria-busy", "true");
        await expect(submit).toHaveAccessibleName("Registrando…");
        await expectBusyButtonFocused(submit);
        expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(1);
        expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);

        releaseFirstTransfer();
        await expect(form.getByRole("alert")).toBeVisible();
        await expect(submit).toHaveAccessibleName("Registrar traspaso");
        await expect(submit).toBeFocused();
        await expect(form.getByLabel("Concepto")).toHaveValue("Traspaso estable E2E");

        await submit.press("Enter");
        await expect(page.getByRole("status").filter({hasText: "Traspaso registrado."})).toBeVisible();
        await expect(form).toHaveCount(0);
        await expect(trigger).toBeFocused();
      } finally {
        releaseFirstTransfer();
      }
    });
}

for (const {viewport, reducedMotion} of formFocusScenarios) {
    addTransactionStep("webkit", `el editor de movimiento conserva foco y scroll mientras guarda en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
      const {promise: saveGate, resolve: releaseSave} = Promise.withResolvers<void>();
      const {promise: saveStarted, resolve: markSaveStarted} = Promise.withResolvers<void>();
      await page.route(/\/api\/transactions\/\d+\/$/, async (route) => {
        if (route.request().method() !== "PATCH") {
          await route.continue();
          return;
        }
        markSaveStarted();
        await saveGate;
        await route.fulfill({status: 403, contentType: "application/json", body: JSON.stringify({error: "No se pudo guardar el movimiento."})});
      });

      try {
        await openApp(page, "/?tab=transactions&q=Movimiento%20manual%20editable%20E2E");
        const row = ledgerRows(page).filter({hasText: "Movimiento manual editable E2E"});
        await expect(row).toBeVisible();
        await openRowActions(row);
        await row.getByRole("button", {name: "Editar Movimiento manual editable E2E"}).click();
        const form = page.locator(".composer-panel").first().locator("form");
        const description = form.getByLabel("Concepto");
        await replaceControlledInput(description, "Movimiento manual pendiente E2E");
        const submit = form.locator("button[type=submit]");
        await submit.scrollIntoViewIfNeeded();
        await submit.focus();
        const scrollBefore = await page.evaluate(() => window.scrollY);
        const submitTop = (await submit.boundingBox())?.y;
        await submit.press("Enter");
        await saveStarted;
        await expect(form).toHaveAttribute("aria-busy", "true");
        await expect(submit).toHaveAccessibleName("Guardando…");
        await expectBusyButtonFocused(submit);
        expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);

        releaseSave();
        await expect(form.getByRole("alert")).toBeVisible();
        await expect(submit).toHaveAccessibleName("Guardar cambios");
        await expect(submit).toBeFocused();
        await expect(description).toHaveValue("Movimiento manual pendiente E2E");
        const submitTopAfter = (await submit.boundingBox())?.y;
        expect(submitTopAfter).not.toBeUndefined();
        expect(Math.abs(submitTopAfter! - submitTop!)).toBeLessThan(1);
      } finally {
        releaseSave();
      }
    });
}

test("Movimientos muestra el recuento de texto sin quitar ancho de escritura", async ({page}) => {
  await openApp(page, "/?tab=transactions&q=Movimiento%20manual%20editable%20E2E");
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  const live = page.locator("[data-transaction-count]");
  await expect(live).toHaveText("1 resultado en el registro");
  await expect(live).toHaveAttribute("aria-live", "polite");
  for (const width of [1366, 1024, 390]) {
    await page.setViewportSize({width, height: 768});
    await search.focus();
    const inline = page.locator(".transactions-tools__count");
    const visible = width === 1366 ? inline : live;
    await expect(visible).toBeInViewport();
    await expect(visible).toHaveText(/^1 resultado/);
    expect((await visible.boundingBox())!.height).toBeGreaterThan(10);
    await expect(inline).toHaveAttribute("aria-hidden", "true");
    if (width === 1366) {
      expect((await inline.boundingBox())!.x).toBeLessThan((await search.boundingBox())!.x);
      expect((await live.boundingBox())!.height).toBeLessThanOrEqual(1);
    } else {
      await expect(inline).toBeHidden();
      expect((await live.boundingBox())!.y).toBeLessThan((await ledgerRows(page).first().boundingBox())!.y);
    }
    const inputWidth = (await search.boundingBox())!.width;
    const withoutCount = await inline.evaluate((el) => {
      el.style.display = "none";
      const width = document.querySelector(".transactions-tools__find input")!.getBoundingClientRect().width;
      el.style.removeProperty("display");
      return width;
    });
    expect(inputWidth).toBeCloseTo(withoutCount, 0);
    await expect(search).toBeFocused();
  }
  await search.press("Escape");
  await expect(search).toBeHidden();
  await expect(page.getByRole("button", {name: "Buscar movimientos", exact: true})).toBeFocused();
  await expect(page).not.toHaveURL(/[?&]q=/);
  await expect(live).toHaveClass("sr-only");
});

test("Movimientos mantiene la búsqueda y ambos destinos de teclado con texto al 200 %", async ({page}) => {
  await openApp(page, "/?tab=transactions&q=E2E");
  await expect(ledgerRows(page).first()).toBeVisible();
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  const menu = ledgerMenu(page);
  for (const width of [1024, 390]) {
    await page.setViewportSize({width, height: 768});
    if (width === 1024) await expect(page.getByRole("heading", {name: "Movimientos", level: 1})).toHaveCount(1);
    await search.focus();
    expect((await search.boundingBox())!.width).toBeGreaterThanOrEqual(118);
    await page.keyboard.press("Tab");
    const clear = page.getByRole("button", {name: "Limpiar búsqueda"});
    await expect(clear).toBeFocused();
    expect((await clear.boundingBox())!.width).toBeGreaterThanOrEqual(44);
    await page.keyboard.press("Tab");
    await expect(page.getByRole("button", {name: "Filtros", exact: true})).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(menu).toBeFocused();
    for (const name of ["Totales de esta vista", "Vistas guardadas"]) {
      await menu.press("Enter");
      const sheet = page.getByRole("dialog", {name: "Movimientos", exact: true});
      const destination = sheet.getByRole("button", {name});
      await expect(destination).toBeVisible();
      expect(await sheet.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
      await destination.press("Enter");
      await expect(page.getByRole("dialog", {name})).toBeVisible();
      await page.keyboard.press("Escape");
      await expect(menu).toBeFocused();
      await expect(search).toHaveValue("E2E");
    }
  }
});

addTransactionStep("webkit", "mantiene filas, scroll y foco mientras llega una nueva búsqueda", async (page) => {
  const {promise: heldRequest, resolve: releaseRequest} = Promise.withResolvers<void>();
  const {promise: requestStarted, resolve: markRequestStarted} = Promise.withResolvers<void>();
  await page.route("**/api/transactions/**", async (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "sin-resultados-lento-e2e") {
      markRequestStarted();
      await heldRequest;
    }
    await route.continue();
  });

  try {
    await page.setViewportSize({width: 1280, height: 480});
    await openApp(page, "/?tab=transactions&q=E2E");
    const row = page.locator(".ui-statement-ledger__row").filter({hasText: "Movimiento manual editable E2E"});
    await expect(row).toBeVisible();
    const search = page.getByRole("searchbox", {name: "Búsqueda"});
    await search.focus();
    await page.evaluate(() => window.scrollTo(0, Math.min(320, document.documentElement.scrollHeight - innerHeight)));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    expect(scrollBefore).toBeGreaterThan(0);

    await replaceControlledInput(search, "sin-resultados-lento-e2e");
    await requestStarted;
    await expect(page.locator(".view-stack")).toHaveAttribute("aria-busy", "true");
    await expect(page.locator("[data-transaction-count]")).toHaveText("Actualizando resultados…");
    await expect(row).toBeVisible();
    await expect(search).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  } finally {
    releaseRequest();
  }

  await expect(page.getByRole("region", {name: "No hay movimientos para mostrar."})).toBeVisible();
  await expect(page.locator("[data-transaction-count]")).toHaveText("0 resultados en el registro");
  await expect(page.getByRole("searchbox", {name: "Búsqueda"})).toBeFocused();
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  addTransactionStep("webkit", `Movimientos conserva lectura y foco si falla una búsqueda sin conexión en ${viewport.label}`, async (page, testInfo) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await openApp(page, "/?tab=transactions&q=Movimiento%20manual%20editable%20E2E");
  const row = ledgerRows(page).first();
  await expect(row).toBeVisible();
  await page.waitForLoadState("networkidle");
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.focus();
  const rowDocumentTop = await row.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
  await page.evaluate((top) => window.scrollTo(0, Math.max(0, top - 180)), rowDocumentTop);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const headerHeightBefore = await page.locator(".app-header").evaluate((header) => header.getBoundingClientRect().height);
  const rowTopBefore = await row.evaluate((element) => element.getBoundingClientRect().top);
  await row.evaluate((element) => element.setAttribute("data-e2e-identity", "retained"));

  await page.context().setOffline(true);
  await expect(page.getByRole("status", {name: /Sin conexión/})).toBeVisible();
  await page.screenshot({path: testInfo.outputPath(`offline-status-${viewport.width}.png`), fullPage: false});
  expect(await page.locator(".app-header").evaluate((header) => header.getBoundingClientRect().height)).toBe(headerHeightBefore);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  expect(await row.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(rowTopBefore, 0);

  await replaceControlledInput(search, "offline");
  await expect(page.getByRole("alert")).toBeVisible();
    await expect(page.locator(".view-stack")).toHaveAttribute("aria-busy", "false");
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-e2e-identity", "retained");
  await expect(search).toBeFocused();
  });
}

test("Movimientos conserva el listado y el foco al reintentar una búsqueda interrumpida", appStep(scenarioTimeout, async (page) => {
  const query = "Compra con adjuntos E2E";
  let attempts = 0;
  await page.route("**/api/transactions/**", (route) => {
    if (new URL(route.request().url()).searchParams.get("q") !== query) return route.continue();
    attempts += 1;
    if (attempts === 1) return route.abort("failed");
    if (attempts === 2) return route.fulfill({contentType: "application/json", body: '{"results":['});
    return route.continue();
  });
  await openApp(page, "/?tab=transactions&q=E2E");
  const first = ledgerRows(page).first();
  await first.evaluate(row => row.setAttribute("data-retained", "true"));
  const field = page.getByRole("searchbox", {name: "Búsqueda"});
  await field.fill(query);
  const retry = page.getByRole("button", {name: "Reintentar", exact: true});
  await expect(page.getByRole("alert")).toContainText("Puedes reintentar sin perder los filtros. Se muestran los resultados anteriores.");
  await expect(field).toBeFocused();
  await retry.press("Enter");
  await expect.poll(() => attempts).toBe(2);
  await expect(retry).toBeFocused();
  await expect(first).toHaveAttribute("data-retained", "true");
  await expect(page.locator("[data-transaction-count]")).toHaveText("Resultados anteriores");
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-transaction-count]")).toHaveText("1 resultado en el registro");
  await expect(page.locator('.transactions-page [data-ledger-slot="results"]')).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(field).toHaveValue(query);
  expect(new URL(page.url()).searchParams.get("q")).toBe(query);
  expect(attempts).toBe(3);
}));

test("Movimientos separa el aviso sin conexión del reintento en horizontal", appStep(scenarioTimeout, async (page) => {
  await page.setViewportSize({width: 568, height: 320});
  await openApp(page, "/?tab=transactions&q=E2E");
  const row = ledgerRows(page).first();
  await expect(row).toBeVisible();
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await page.waitForLoadState("networkidle");
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.focus();
  const top = (await row.boundingBox())!.y;
  await page.context().setOffline(true);
  const offline = page.getByRole("status", {name: /Sin conexión/});
  await expect(offline).toBeVisible();
  await replaceControlledInput(search, "Compra con adjuntos E2E");
  const retry = page.getByRole("button", {name: "Reintentar"});
  await expect(retry).toBeInViewport({ratio: 1});
  await expect(search).toBeFocused();
  await expect(offline).toHaveText("Sin conexión");
  expect((await row.boundingBox())!.y).toBeCloseTo(top, 0);
  for (const width of [568, 720, 390]) {
    await page.setViewportSize({width, height: width === 390 ? 400 : 338});
    await expect.poll(() => offline.evaluate(el => {
      const status = el.getBoundingClientRect();
      const input = document.querySelector("#transactions-query")!.getBoundingClientRect();
      return status.left >= input.right && status.right <= innerWidth && status.bottom <= input.bottom + 1
        && input.width >= 100 && document.documentElement.scrollWidth <= innerWidth;
    })).toBe(true);
    await expect(retry).toBeInViewport({ratio: 1});
  }
  await page.setViewportSize({width: 568, height: 320});
  await selectRows(page);
  await row.getByRole("checkbox").press("Space");
  const actions = page.getByRole("button", {name: "Acciones", exact: true});
  await expect(actions).toBeEnabled();
  await expect.poll(async () => (await offline.boundingBox())!.x - await actions.evaluate(el => el.getBoundingClientRect().right))
    .toBeGreaterThanOrEqual(0);
  await expect(retry).toBeInViewport({ratio: 1});
  await page.getByRole("button", {name: "Cancelar selección"}).click();
  await page.context().setOffline(false);
  await expect(offline).toHaveCount(0);
  await retry.press("Enter");
  await expect(page.locator("[data-transaction-count]")).toHaveText("1 resultado en el registro");
  await expect(search).toHaveValue("Compra con adjuntos E2E");
}));

test("Movimientos deja leer el error entero y reintentar con texto al 200 %", appStep(scenarioTimeout, async (page) => {
  const query = "Compra con adjuntos E2E";
  const message = "Consulta interrumpida. Referencia ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890.";
  let attempts = 0;
  await page.route("**/api/transactions/**", route => {
    if (new URL(route.request().url()).searchParams.get("q") !== query) return route.continue();
    if (++attempts < 3) return route.fulfill({status: 503, json: {error: message}});
    return route.continue();
  });
  await page.setViewportSize({width: 320, height: 568});
  await openApp(page, "/?tab=transactions&q=E2E");
  await expect(ledgerRows(page).first()).toBeVisible();
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await page.getByRole("searchbox", {name: "Búsqueda"}).fill(query);
  const alert = page.getByRole("alert");
  const more = alert.getByRole("button", {name: "Ver error"});
  const retry = alert.getByRole("button", {name: "Reintentar"});
  await expect(alert).toHaveAccessibleName("No se pudieron cargar los movimientos");
  await expect(alert).toHaveAccessibleDescription(message + " Se muestran los resultados anteriores.");
  for (const viewport of [{width: 320, height: 568}, {width: 568, height: 320}]) {
    await page.setViewportSize(viewport);
    for (const button of [more, retry]) {
      await expect.poll(() => button.evaluate(el => {
        const box = el.getBoundingClientRect();
        return el.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2));
      })).toBe(true);
    }
    await more.press("Enter");
    const sheet = page.getByRole("dialog", {name: "No se pudieron cargar los movimientos"});
    await expect(sheet).toContainText(message);
    expect(await sheet.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
    await page.keyboard.press("Escape");
    await expect(more).toBeFocused();
  }
  expect(attempts).toBe(1);
  await page.setViewportSize({width: 320, height: 568});
  await expect(retry).toBeInViewport();
  const anchor = await page.evaluate(() => scrollY);
  await retry.press("Enter");
  await expect.poll(() => attempts).toBe(2);
  await expect(retry).toBeFocused();
  expect(await page.evaluate(() => scrollY)).toBeCloseTo(anchor, 0);
  await page.keyboard.press("Enter");
  await expect(page.locator("[data-transaction-count]")).toHaveText("1 resultado en el registro");
  await expect(alert).toHaveCount(0);
  expect(attempts).toBe(3);
}));

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
addTransactionStep("webkit", `Movimientos conserva la fila y el ancla si falla una nueva búsqueda en ${viewport.label}`, async (page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: viewport.width === 390 ? "reduce" : "no-preference"});
  await page.route("**/api/transactions/**", (route) => {
    if (new URL(route.request().url()).searchParams.get("q") === "fallo-sin-respuesta-e2e") {
      return route.fulfill({status: 403, contentType: "application/json", body: JSON.stringify({error: "Búsqueda no autorizada."})});
    }
    return route.continue();
  });
  await openApp(page, "/?tab=transactions&q=E2E");
  await page.waitForLoadState("networkidle");
  const row = ledgerRows(page).first();
  await expect(row).toBeVisible();
  await row.evaluate((element) => element.setAttribute("data-e2e-identity", "retained"));
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.focus();
  const rowDocumentTop = await row.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
  const maxScroll = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  const scrollTarget = Math.min(Math.max(0, rowDocumentTop - 180), Math.max(0, maxScroll - 160));
  await page.evaluate((top) => window.scrollTo(0, top), scrollTarget);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  expect(maxScroll - scrollBefore).toBeGreaterThan(100);
  const rowTopBefore = await row.evaluate((element) => element.getBoundingClientRect().top);
  const failedResponse = page.waitForResponse((response) => new URL(response.url()).searchParams.get("q") === "fallo-sin-respuesta-e2e" && response.status() === 403);
  await replaceControlledInput(search, "fallo-sin-respuesta-e2e");
  await failedResponse;

  await expect(page.getByRole("alert")).toContainText("Se muestran los resultados anteriores.");
  await expect(page.locator("[data-transaction-count]")).toHaveText("Resultados anteriores");
  await expect(page.locator("[data-transaction-count]")).toHaveAttribute("aria-hidden", "true");
  await expect(page.getByRole("button", {name: "Reintentar", exact: true})).toBeInViewport();
  await expect(page.locator(".view-stack")).toHaveAttribute("aria-busy", "false");
  await expect(row).toBeVisible();
  await expect(row).toHaveAttribute("data-e2e-identity", "retained");
  await expect(search).toBeFocused();
  expect(await row.evaluate((element) => element.getBoundingClientRect().top)).toBeCloseTo(rowTopBefore, 0);
  expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(24);
});
}

for (const reducedMotion of ["reduce", "no-preference"] as const) {
addTransactionStep("webkit", `reordena resultados sin reemplazar filas y respeta reduced motion (${reducedMotion})`, async (page) => {
  await page.setViewportSize({width: 1280, height: 480});
  await page.emulateMedia({reducedMotion});
  let initialPayload: {results: Array<Record<string, unknown>>; [key: string]: unknown} | undefined;
  await page.route("**/api/transactions/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("q") === "reorder-e2e" && initialPayload) {
      return route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({...initialPayload, results: [...initialPayload.results].reverse()})});
    }
    const response = await route.fetch();
    const payload = await response.json() as {results: Array<Record<string, unknown>>; [key: string]: unknown};
    if (url.searchParams.get("q") === "E2E") initialPayload = payload;
    return route.fulfill({response, json: payload});
  });

  await openApp(page, "/?tab=transactions&q=E2E");
  const rows = page.locator(".ui-statement-ledger__row");
  await expect(rows.first()).toBeVisible();
  const initialIds = await rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-ledger-item-id")));
  expect(initialIds.length).toBeGreaterThan(1);
  const preservedId = initialIds[0]!;
  await page.locator(`[data-ledger-item-id="${preservedId}"]`).evaluate((row) => row.setAttribute("data-e2e-identity", "preserved"));
  await expect(ledgerRows(page).first()).toBeVisible();
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.focus();
  await page.evaluate(() => window.scrollTo(0, Math.min(320, document.documentElement.scrollHeight - innerHeight)));
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const before = await rows.evaluateAll((elements) => {
    const row = elements.find((element) => element.getBoundingClientRect().top >= document.querySelector(".app-header")!.getBoundingClientRect().bottom)!;
    return {id: row.getAttribute("data-ledger-item-id"), y: row.getBoundingClientRect().top};
  });
  const reorderRequest = page.waitForRequest((request) => new URL(request.url()).searchParams.get("q") === "reorder-e2e");
  const observation = await page.evaluateHandle(() => {
    let moved = false;
    const sample = () => {
      for (const row of document.querySelectorAll(".ui-statement-ledger__row")) {
        const transform = getComputedStyle(row).transform;
        if (transform !== "none" && !new DOMMatrixReadOnly(transform).isIdentity) moved = true;
      }
      frame = requestAnimationFrame(sample);
    };
    let frame = requestAnimationFrame(sample);
    return async () => {
      await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      cancelAnimationFrame(frame);
      return moved;
    };
  });
  await replaceControlledInput(search, "reorder-e2e");
  await reorderRequest;

  await expect.poll(() => rows.evaluateAll((elements) => elements.map((element) => element.getAttribute("data-ledger-item-id")))).toEqual([...initialIds].reverse());
  expect(await observation.evaluate(stop => stop())).toBe(reducedMotion === "no-preference");
  await expect(page.locator(`[data-ledger-item-id="${preservedId}"]`)).toHaveAttribute("data-e2e-identity", "preserved");
  await expect(search).toBeFocused();
  expect(scrollBefore).toBeGreaterThan(0);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  await search.press("Escape");
  await expect(search).toHaveValue("");
  const original = page.locator(`[data-ledger-item-id="${before.id}"]`);
  await expect.poll(async () => (await original.boundingBox())?.y).toBeCloseTo(before.y, 0);
  expect(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(reducedMotion === "reduce");
});
}

addTransactionStep("chromium", "reabre un movimiento CSV y lo devuelve a revisión", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/?tab=transactions&q=Compra%20CSV%20reabrible%20E2E");
  const row = ledgerRows(page).filter({hasText: "Compra CSV reabrible E2E"});
  await expect(row).toBeVisible();
  await openRowActions(row);
  const reopen = row.getByRole("button", {name: "Reabrir Compra CSV reabrible E2E"});
  const transactionId = await row.getAttribute("data-ledger-item-id");
  expect(transactionId).toBe("45");
  const {promise: reopenFailureGate, resolve: releaseReopenFailure} = Promise.withResolvers<void>();
  const {promise: reopenFailureStarted, resolve: markReopenFailureStarted} = Promise.withResolvers<void>();
  const {promise: reopenSuccessGate, resolve: releaseReopenSuccess} = Promise.withResolvers<void>();
  const {promise: reopenSuccessStarted, resolve: markReopenSuccessStarted} = Promise.withResolvers<void>();
  let reopenRequests = 0;
  await page.route(`**/api/transactions/${transactionId}/reopen/`, async (route) => {
    reopenRequests += 1;
    if (reopenRequests === 1) {
      markReopenFailureStarted();
      await reopenFailureGate;
      await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "No se pudo reabrir; inténtalo de nuevo."})});
      return;
    }
    if (reopenRequests === 2) {
      markReopenSuccessStarted();
      await reopenSuccessGate;
      await route.continue();
      return;
    }
    await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Solicitud de reapertura duplicada."})});
  });
  await reopen.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const rowTopBefore = (await row.boundingBox())?.y;
  try {
    await page.keyboard.press("Enter");
    await reopenFailureStarted;
    await expect(row).toHaveAttribute("aria-busy", "true");
    await expect(reopen).toHaveAttribute("aria-disabled", "true");
    await expect(reopen).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await row.boundingBox())?.y).toBeCloseTo(rowTopBefore!, 0);

    await reopen.press("Enter");
    expect(reopenRequests).toBe(1);
    await expect(reopen).toBeFocused();
    releaseReopenFailure();
    await expect(row.getByRole("alert")).toHaveText("No se pudo reabrir; inténtalo de nuevo.");
    await expect(row).toBeVisible();
    await expect(reopen).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await row.boundingBox())?.y).toBeCloseTo(rowTopBefore!, 0);

    await reopen.press("Enter");
    await reopenSuccessStarted;
    expect(reopenRequests).toBe(2);
    await expect(row).toHaveAttribute("aria-busy", "true");
    await expect(reopen).toBeFocused();
    releaseReopenSuccess();
    await expect(row).toHaveCount(0);
    await expect(page.locator(".view-stack > .sr-status")).toHaveText("Movimiento reabierto para revisión.");
    await expect(page.getByRole("region", {name: "No hay movimientos para mostrar."})).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  } finally {
    releaseReopenFailure();
    releaseReopenSuccess();
  }
  const imports = await page.request.get("/api/imports/");
  expect(imports.ok()).toBe(true);
  expect((await imports.json()).batches).toContainEqual(expect.objectContaining({id: 1, status: "review", pending_count: 1}));
  const pending = await page.request.get("/api/imports/1/rows/?page=1&status=pending");
  expect(pending.ok()).toBe(true);
  expect((await pending.json()).results).toMatchObject([{id: 1, batch_id: 1, status: "pending", transaction_id: 45}]);
});

addTransactionStep("critical-webkit", "privacidad en Movimientos conserva máscara, foco y scroll entre móvil y escritorio", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=transactions&q=Ocio%20directo%20E2E");
  await expect(page.locator(".ui-statement-ledger__row")).toHaveCount(1);
  const heading = page.getByRole("searchbox", {name: "Búsqueda"});
  const assertTransactionAmounts = async (privacyMode: boolean) => {
    if (privacyMode) {
      await expect(page.getByText(/18,00/)).toHaveCount(0);
      await expect(page.getByLabel(/18,00/)).toHaveCount(0);
      await expect(ledgerRows(page).getByLabel("Importe oculto")).toHaveCount(1);
      await expect(ledgerRows(page).getByRole("button", {name: /Acciones para/})).not.toHaveAccessibleDescription(/18,00/);
    } else await expect(page.getByLabel(/Importe: -18,00/)).toBeVisible();
  };
  const more = page.locator(".bottom-nav").getByRole("button", {name: "Más", exact: true});
  await togglePrivacyPreservingPageAnchor(page, more, heading, assertTransactionAmounts);

  await page.setViewportSize({width: 1280, height: 900});
  await expect(page.locator(".ui-statement-ledger__row")).toHaveCount(1);
  await togglePrivacyPreservingPageAnchor(page, heading, heading, assertTransactionAmounts);
});

test("Encuentra un gasto por importe en el móvil, corrige su categoría y la deshace", {tag: "@app-critical"}, async ({page}) => {
  await page.setViewportSize({width: 375, height: 667});
  await openApp(page, "/?tab=transactions");
  await page.getByRole("button", {name: "Buscar movimientos"}).click();
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.fill("+24,75 €");
  await expect(page.getByRole("heading", {name: "No hay movimientos para mostrar."})).toBeVisible();
  await search.fill("−24,75 €");
  const rows = ledgerRows(page);
  const purchase = rows.filter({hasText: "Compra con adjuntos E2E"});
  await expect(rows).toHaveCount(1);
  await expect(purchase).toBeVisible();
  await openRowActions(purchase);
  const category = purchase.getByRole("combobox", {name: "Categoría de Compra con adjuntos E2E"});
  const original = await category.inputValue();
  const next = await category.locator("option").evaluateAll((options, current) => options
    .map((option) => (option as HTMLOptionElement).value).find((value) => value && value !== current), original);
  expect(next).toBeTruthy();
  await category.selectOption(next!);
  await expect(category).toHaveValue(next!);
  const undo = page.getByRole("button", {name: "Deshacer"});
  await expect(undo).toBeInViewport();
  await undo.click();
  await expect(category).toHaveValue(original);
  await expect(undo).toHaveCount(0);
  await expect(category).toBeEnabled();
  await expect(search).toHaveValue("−24,75 €");
  await page.reload();
  await expect(rows).toHaveCount(1);
  await openRowActions(purchase);
  await expect(category).toHaveValue(original);
});

test("Movimientos mantiene el signo y la moneda con la cifra y alinea las columnas entre días", async ({page}) => {
  await page.route(url => url.pathname === "/api/transactions/", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    Object.assign(payload.results[1], {amount: 1921345, signed_amount: -1921345});
    await route.fulfill({response, json: payload});
  });
  await openApp(page, "/?tab=transactions");
  const rows = ledgerRows(page);
  await expect(rows.nth(1).locator(".ui-money-amount")).toHaveText(/-1\.921\.345,00\s*€/);
  expect(await page.locator(".ui-statement-ledger__day").count()).toBeGreaterThan(1);
  const geometry = () => rows.locator(".ui-statement-ledger__summary").evaluateAll(elements => elements.map(row => {
    const field = (name: string) => row.querySelector(".ui-statement-ledger__" + name)!.getBoundingClientRect();
    const value = row.querySelector(".ui-money-amount")!;
    const ink = document.createRange();
    ink.selectNodeContents(value);
    const amount = value.getBoundingClientRect();
    return {
      columns: [field("concept").left, field("category").left, field("account").left],
      amountRight: amount.right,
      lines: new Set([...ink.getClientRects()].map(rect => Math.round(rect.top))).size,
      fits: amount.right <= row.getBoundingClientRect().right && amount.left >= field("account").right,
    };
  }));
  for (const width of [390, 1024, 1366, 1920]) {
    await page.setViewportSize({width, height: 900});
    const readings = await geometry();
    expect(readings.every(row => row.lines === 1 && row.fits)).toBe(true);
    if (width === 390) continue;
    expect(new Set(readings.map(row => row.columns.join())).size).toBe(1);
    // In Firefox, DOMRect.right adds a separately rounded x and width.
    // Compare the full spread across rows, keeping raw values for state changes.
    const edges = readings.map(row => row.amountRight);
    expect(Math.max(...edges) - Math.min(...edges)).toBeCloseTo(0, 3);
    await openRowActions(rows.nth(1));
    await expect.poll(geometry).toEqual(readings);
    await page.keyboard.press("Escape");
  }
  const before = await geometry();
  await selectRows(page);
  await expect(rows.first().getByRole("checkbox")).toBeVisible();
  await expect.poll(geometry).toEqual(before);
});

test("al ampliar la letra, volver al movimiento anterior lo deja debajo de la cabecera fija", async ({page}) => {
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/?tab=transactions");
  const action = ledgerRows(page).nth(5).getByRole("button", {name: /^Acciones para/});
  await expect(action).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const visibleTop = () => action.evaluate(button =>
    button.getBoundingClientRect().top - document.querySelector(".app-header")!.getBoundingClientRect().bottom);
  for (const width of [320, 1024]) {
    await page.setViewportSize({width, height: 640});
    await action.focus();
    await action.evaluate(button => button.scrollIntoView({block: "start", behavior: "instant"}));
    await expect.poll(visibleTop).toBeGreaterThanOrEqual(0);
    await page.keyboard.press("Tab");
    await page.evaluate(() => window.scrollBy({top: 270, behavior: "instant"}));
    await page.keyboard.press("Shift+Tab");
    await expect(action).toBeFocused();
    await expect.poll(visibleTop).toBeGreaterThanOrEqual(0);
  }
});

test("Movimientos mantiene legibles la cabecera, el concepto y el importe con letra doble al seleccionar", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=transactions");
  const rows = ledgerRows(page);
  await expect(rows.nth(1)).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const readable = () => rows.locator(".ui-statement-ledger__summary").evaluateAll(items => items.every(item => {
    const label = item.querySelector(".ui-statement-ledger__concept")!.getBoundingClientRect();
    const amount = item.querySelector(".ui-money-amount")!;
    const ink = document.createRange();
    ink.selectNodeContents(amount);
    const lines = new Set([...ink.getClientRects()].map(rect => Math.round(rect.top)));
    return lines.size === 1 && label.width >= item.clientWidth / 2 && amount.getBoundingClientRect().top >= label.bottom;
  }));
  const title = page.getByRole("heading", {name: "Movimientos", level: 1});
  await expect(title).toBeInViewport();
  expect(await title.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await expect.poll(readable).toBe(true);
  await selectRows(page);
  const last = rows.last().getByRole("checkbox");
  await last.press("Space");
  await expect(last).toBeChecked();
  await expect.poll(readable).toBe(true);
  const cancel = page.getByRole("button", {name: "Cancelar selección"});
  const actions = page.getByRole("button", {name: "Acciones", exact: true});
  await cancel.focus();
  await page.keyboard.press("Tab");
  await expect(actions).toBeFocused();
  await expect(actions).toBeInViewport({ratio: 1});
  await expect(cancel).toBeInViewport({ratio: 1});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.keyboard.press("Shift+Tab");
  await expect(cancel).toBeFocused();
  await cancel.press("Enter");
  await expect(last).toBeHidden();
  await expect.poll(readable).toBe(true);
});

test("Movimientos conserva los céntimos y la moneda incluso con trece cifras y texto ampliado", async ({page}) => {
  await page.route(url => url.pathname === "/api/transactions/", async route => {
    const response = await route.fetch();
    const payload = await response.json();
    for (const [index, amount] of [1_234_567_890_123.45, -1_921_345.67].entries()) {
      Object.assign(payload.results[index], {amount: Math.abs(amount), signed_amount: amount});
    }
    await route.fulfill({response, json: payload});
  });
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=transactions");
  const values = ledgerRows(page).locator(".ui-money-amount");
  await expect(values.first()).toHaveText(/\+1\.234\.567\.890\.123,45\s*€/);
  await expect(values.nth(1)).toHaveText(/-1\.921\.345,67\s*€/);
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  expect(await values.evaluateAll(items => items.slice(0, 2).every(el => {
    const range = document.createRange();
    range.selectNodeContents(el);
    const rects = range.getClientRects();
    const row = el.closest(".ui-statement-ledger__row")!.getBoundingClientRect();
    return rects.length === 1 && rects[0].left >= row.left && rects[0].right <= row.right;
  }))).toBe(true);
});

test("Movimientos consume el arquetipo estable sin Panel y conserva su geometría @chromium-only", {tag: "@app-critical"}, async ({page}) => {
  for (const width of [320, 393, 1280]) {
    await page.setViewportSize({width, height: 900});
    await openApp(page, "/?tab=transactions");
    const archetype = page.locator("[data-ledger-archetype]");
    await expect(archetype).toBeVisible();
    const toolbar = page.locator(".app-header .transactions-tools");
    await expect(toolbar).toBeVisible();
    await expect(archetype.locator(":scope > [data-ledger-slot=filter]")).toBeHidden();
    await expect(archetype.locator(":scope > [data-ledger-slot=results]")).toBeVisible();
    expect(await archetype.locator(":scope > [data-ledger-slot]").evaluateAll((slots) => slots.map((slot) => slot.getAttribute("data-ledger-slot")))).toEqual(["header", "filter", "results"]);
    await expect(archetype.locator(".panel")).toHaveCount(0);
    await expect(archetype.locator("[data-ledger-slot=results] .ui-statement-ledger")).toBeVisible();
    const firstDate = archetype.locator(".ui-statement-ledger__day > h2 time").first();
    await expect(firstDate).toBeVisible();
    await expect(firstDate).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}$/);
    const row = ledgerRows(page).first();
    const box = (await row.boundingBox())!;
    expect(box.y).toBeLessThan(125);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(row.locator(".ui-statement-ledger__concept")).toBeVisible();
    await expect(row.locator(".ui-statement-ledger__amount")).toBeVisible();
    for (const name of ["category", "account"]) {
      const field = row.locator(".ui-statement-ledger__" + name);
      if (width < 400) await expect(field).toBeHidden();
      else await expect(field).toBeVisible();
    }
    const geometry = await archetype.evaluate((element) => {
      const bounds = element.getBoundingClientRect();
      const ledger = element.querySelector<HTMLElement>(".ui-statement-ledger")!.getBoundingClientRect();
      return {left: bounds.left, right: bounds.right, width: innerWidth, pageWidth: document.documentElement.scrollWidth, ledgerLeft: ledger.left, ledgerRight: ledger.right};
    });
    expect(geometry.left).toBeGreaterThanOrEqual(0);
    expect(geometry.right).toBeLessThanOrEqual(geometry.width);
    expect(geometry.pageWidth).toBeLessThanOrEqual(geometry.width);
    expect(geometry.ledgerLeft).toBeGreaterThanOrEqual(geometry.left);
    expect(geometry.ledgerRight).toBeLessThanOrEqual(geometry.right);
    const menuButton = ledgerMenu(page);
    const filters = page.getByRole("button", {name: "Filtros", exact: true});
    expect((await menuButton.boundingBox())!.y).toBeCloseTo((await filters.boundingBox())!.y, 0);
    await expect(menuButton).toHaveAttribute("aria-expanded", "false");
    await expect(page.getByRole("button", {name: "Guardar filtros actuales"})).toHaveCount(0);
    const views = page.getByRole("button", {name: "Vistas guardadas", exact: true});
    await menuButton.click();
    const overflow = page.getByRole("dialog", {name: "Movimientos", exact: true});
    for (const action of ["Vistas guardadas", "Totales de esta vista", "Añadir movimiento"]) {
      await expect(overflow.getByRole("button", {name: action, exact: true})).toHaveCount(width < 400 ? 1 : 0);
    }
    if (width >= 400) await page.keyboard.press("Escape");
    await views.click();
    const menu = page.getByRole("dialog", {name: "Vistas guardadas"});
    await expect(menu.getByRole("button", {name: "Guardar filtros actuales"})).toBeVisible();
    const menuBounds = await menu.boundingBox();
    expect(menuBounds!.x).toBeGreaterThanOrEqual(0);
    expect(menuBounds!.x + menuBounds!.width).toBeLessThanOrEqual(width);
    await page.keyboard.press("Escape");
    await expect(width < 400 ? menuButton : views).toBeFocused();
  }
});

addTransactionStep("critical-webkit", "la selección productiva mantiene rango y cancelación", async (page) => {
  await openApp(page, "/?tab=transactions");
  await selectRows(page);
  const checkboxes = page.getByRole("checkbox", {name: /^Seleccionar /});
  const first = checkboxes.nth(0);
  const third = checkboxes.nth(2);
  await first.click();
  await third.click({modifiers: ["Shift"]});
  await expect(first).toBeChecked();
  await expect(checkboxes.nth(1)).toBeChecked();
  await expect(third).toBeChecked();
  await expect(page.getByText("3 elegidos", {exact: true})).toBeVisible();
  await expect(page.getByRole("button", {name: "Acciones", exact: true})).toBeEnabled();
  await page.getByRole("button", {name: "Cancelar selección"}).click();
  await expect(ledgerMenu(page)).toBeFocused();
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
for (const initialQuery of ["E2E", ""]) {
addTransactionStep("webkit", `la búsqueda vacía conserva el foco y devuelve la posición al cancelar en ${viewport.label} ${initialQuery ? "con consulta previa" : "sin filtros"}`, async (page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await openApp(page, initialQuery ? "/?tab=transactions&q=E2E" : "/?tab=transactions");
  await page.waitForLoadState("networkidle");
  await expect(ledgerRows(page).first()).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, Math.min(120, document.documentElement.scrollHeight - innerHeight)));
  if (!initialQuery && viewport.width === 390) await page.getByRole("button", {name: "Buscar movimientos", exact: true}).click();
  const search = page.getByRole("searchbox", {name: "Búsqueda"});
  await search.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const anchor = await ledgerRows(page).evaluateAll((rows) => {
    const header = document.querySelector(".app-header")!.getBoundingClientRect();
    const first = rows.find((row) => row.getBoundingClientRect().top >= header.bottom)!;
    return {id: first.getAttribute("data-ledger-item-id"), y: first.getBoundingClientRect().top};
  });
  const countHeight = initialQuery ? (await page.locator("[data-transaction-count]").boundingBox())!.height : 0;
  const searchTopBefore = (await search.boundingBox())?.y;
  expect(searchTopBefore).not.toBeUndefined();

  await replaceControlledInput(search, "movimiento que no existe E2E");
  await expect(page.getByRole("heading", {name: "No hay movimientos para mostrar."})).toBeVisible();
  await expect(page.getByRole("button", {name: "Limpiar filtros"})).toBeVisible();
  await expect(page.getByRole("button", {name: "Limpiar búsqueda"})).toBeVisible();
  await expect(search).toHaveValue("movimiento que no existe E2E");
  await expect(search).toBeFocused();
  await expect(page.locator(".view-stack")).toHaveAttribute("aria-busy", "false");
  expect(scrollBefore).toBeGreaterThan(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(0);
  expect((await search.boundingBox())?.y).toBeCloseTo(searchTopBefore!, 0);
  await ledgerMenu(page).click();
  await expect(page.getByRole("button", {name: "Seleccionar", exact: true})).toBeDisabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", {name: "Limpiar búsqueda"}).click();

  // Clearing an initial query also removes its count line. Keep the very same row at the same screen position.
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore - Math.round(countHeight));
  const restored = page.locator(`[data-ledger-item-id="${anchor.id}"]`);
  expect((await restored.boundingBox())!.y).toBeCloseTo(anchor.y, 0);
});
}
}

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
addTransactionStep("webkit", `la paginación conserva lectura durante la carga y enfoca la página nueva en ${viewport.label}`, async (page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: "reduce"});
  let firstTransaction: Record<string, unknown> | null = null;
  const {promise: secondPageGate, resolve: releaseSecondPage} = Promise.withResolvers<void>();
  const {promise: secondPageStarted, resolve: markSecondPageStarted} = Promise.withResolvers<void>();
  await page.route("**/api/transactions/**", async (route) => {
    const url = new URL(route.request().url());
    if (url.searchParams.get("q") !== "E2E") return route.continue();
    const response = await route.fetch();
    const payload = await response.json() as {results: Array<Record<string, unknown>>; [key: string]: unknown};
    if (!firstTransaction) firstTransaction = payload.results[0] || null;
    if (!firstTransaction) return route.fulfill({response});
    const pageNumber = Number(url.searchParams.get("page") || 1);
    if (pageNumber === 2) {
      markSecondPageStarted();
      await secondPageGate;
    }
    const results = Array.from({length: 8}, (_, index) => ({
      ...firstTransaction,
      id: 920000 + pageNumber * 100 + index,
      description: `Página ${pageNumber} movimiento ${index + 1}`,
    }));
    await route.fulfill({response, json: {
      ...payload,
      results,
      page: pageNumber,
      count: 16,
      num_pages: 2,
      has_previous: pageNumber > 1,
      has_next: pageNumber < 2,
    }});
  });

  try {
    await openApp(page, "/?tab=transactions&q=E2E");
    await page.waitForLoadState("networkidle");
    const rows = ledgerRows(page);
    await expect(rows).toHaveCount(8);
    await expect(rows.first()).toContainText("Página 1 movimiento 1");
    const pagination = page.getByRole("navigation", {name: "Páginas de movimientos"});
    const next = pagination.getByRole("button", {name: "Página siguiente"});
    await next.scrollIntoViewIfNeeded();
    await next.evaluate((element) => (element as HTMLButtonElement).focus({preventScroll: true}));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const nextTopBefore = (await next.boundingBox())?.y;
    expect(scrollBefore).toBeGreaterThan(0);
    expect(nextTopBefore).not.toBeUndefined();

    await next.press("Enter");
    await secondPageStarted;
    await expect(page.locator(".view-stack")).toHaveAttribute("aria-busy", "true");
    await expect(rows.first()).toContainText("Página 1 movimiento 1");
    await expect(next).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await next.boundingBox())?.y).toBeCloseTo(nextTopBefore!, 0);

    releaseSecondPage();
    await expect(rows.first()).toContainText("Página 2 movimiento 1");
    await expect(page.getByRole("button", {name: "Ir a página 2"})).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("button", {name: "Ir a página 2"})).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await expect(page.locator(".view-stack")).not.toHaveAttribute("aria-busy", "true");
  } finally {
    releaseSecondPage();
  }
});
}

addTransactionStep("critical-webkit", "los adjuntos se abren desde un modal nativo y restauran el foco", async (page) => {
  await openApp(page, "/?tab=transactions&q=Compra%20con%20adjuntos%20E2E");
  const row = ledgerRows(page).filter({hasText: "Compra con adjuntos E2E"});
  await expect(row).toBeVisible();
  await openRowActions(row);
  const trigger = row.getByRole("button", {name: "Ver adjuntos de Compra con adjuntos E2E"});
  const menuTrigger = row.locator(".ui-statement-ledger__menu > .ui-overflow-menu__trigger");
  await trigger.click();
  const dialog = page.getByRole("dialog", {name: "Adjuntos de Compra con adjuntos E2E"});
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("button", {name: "Cerrar adjuntos"})).toBeFocused();
  const attachmentLink = dialog.getByRole("link", {name: "ticket-e2e.pdf"});
  await expect(attachmentLink).toHaveAttribute("href", /\/adjuntos\/\d+\//);
  const attachmentUrl = new URL(await attachmentLink.getAttribute("href") ?? "", page.url()).toString();
  const attachmentResponse = await page.request.get(attachmentUrl);
  expect(attachmentResponse.ok()).toBe(true);
  expect(attachmentResponse.headers()["content-type"]).toBe("application/octet-stream");
  expect(attachmentResponse.headers()["content-disposition"]).toBe('attachment; filename="ticket-e2e.pdf"');
  expect((await attachmentResponse.body()).toString("utf8")).toContain("%PDF-1.4");
  await dialog.getByRole("button", {name: "Cerrar adjuntos"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(menuTrigger).toBeFocused();

  await trigger.click();
  await expect(dialog).toBeVisible();
  await dialog.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(menuTrigger).toBeFocused();
});

addTransactionStep("webkit", "Movimientos aplica la categoría elegida y cierra la selección", async (page) => {
  let submittedRows: number[] = [];
  let submittedCategory = 0;
  await page.route("**/api/transactions/bulk-category/", async (route) => {
    const payload = route.request().postDataJSON() as {rows: number[]; category: number};
    submittedRows = payload.rows;
    submittedCategory = payload.category;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ok: true, updated: payload.rows, message: "Movimientos categorizados."}),
    });
  });

  const optionsResponsePromise = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/options/");
  await openApp(page, "/?tab=transactions");
  const optionsPayload = await (await optionsResponsePromise).json() as {categories: Array<{id: number; name: string}>};
  const expectedCategoryId = optionsPayload.categories.find((item) => item.name === "Comida E2E")?.id;
  expect(expectedCategoryId).toBeDefined();
  const first = ledgerRows(page).filter({hasText: "Compra con adjuntos E2E"});
  const second = ledgerRows(page).filter({hasText: "Salida hija E2E"});
  await expect(first).toBeVisible();
  await expect(second).toBeVisible();
  const expectedRowIds = [Number(await first.getAttribute("data-ledger-item-id")), Number(await second.getAttribute("data-ledger-item-id"))];
  await selectRows(page);
  await expect(ledgerRows(page).first().getByRole("checkbox")).toBeFocused();
  await first.getByRole("checkbox", {name: "Seleccionar Compra con adjuntos E2E"}).check();
  await second.getByRole("checkbox", {name: "Seleccionar Salida hija E2E"}).check();
  await page.getByRole("button", {name: "Acciones", exact: true}).click();
  await page.getByRole("button", {name: "Categorizar", exact: true}).click();
  const categoryGroup = page.getByRole("group", {name: "Categorizar selección"});
  const category = categoryGroup.getByRole("combobox");
  await expect(category).toBeFocused();
  await category.fill("Comida");
  await categoryGroup.getByRole("option", {name: "Comida E2E", exact: true}).click();
  await categoryGroup.getByRole("button", {name: "Aplicar categoría", exact: true}).click();

  await expect.poll(() => submittedRows.length).toBe(2);
  expect(submittedRows).toEqual(expectedRowIds);
  expect(submittedCategory).toBe(expectedCategoryId);
  const toolbar = page.getByRole("region", {name: "Selección de movimientos"});
  await expect(toolbar.getByRole("status")).toHaveText("2 movimientos recategorizados.");
  await expect(ledgerMenu(page)).toBeFocused();
  await expect(page.getByRole("checkbox", {name: "Seleccionar Compra con adjuntos E2E"})).toHaveCount(0);
});

test("Repetir conserva el reparto de la compra y reintentar crea un único gasto", appStep(60_000, async page => {
  await page.setViewportSize({width: 375, height: 812});
  await openApp(page, "/?tab=transactions");
  await openCreation(page, "Añadir movimiento");
  const dialog = page.getByRole("dialog");
  const total = dialog.getByRole("textbox", {name: "Importe", exact: true});
  const save = dialog.getByRole("button", {name: "Guardar movimiento"});
  const name = "Compra de tres partidas";
  await total.fill("12");
  await dialog.getByLabel("Concepto").fill(name);
  await dialog.getByRole("button", {name: "Distribuir categorías"}).click();
  for (const [i, amount] of ["4", "3", "5"].entries()) {
    if (i) await dialog.getByRole("button", {name: "Añadir partida"}).click();
    await dialog.getByLabel(`Categoría de la partida ${i + 1}`).selectOption(String(i + 3));
    await dialog.getByLabel(`Importe de la partida ${i + 1}`).fill(amount);
  }
  const created = waitForAppRefresh(page);
  await save.click();
  await created;
  await expect(dialog).toHaveCount(0);
  await page.getByRole("button", {name: "Buscar movimientos"}).click();
  await replaceControlledInput(page.getByRole("searchbox", {name: "Búsqueda"}), name);
  const rows = ledgerRows(page).filter({hasText: name});
  await expect(rows).toHaveCount(1);
  const repeat = async () => {
    await openRowActions(rows.first());
    await rows.first().getByRole("button", {name: "Repetir " + name}).click();
    await expect(total).toHaveValue("12.00");
    await total.fill("14");
    await dialog.getByRole("button", {name: "Asignar resto a la partida 3"}).click();
    await expect(dialog.getByLabel("Importe de la partida 3")).toHaveValue("7.00");
  };
  const writes: string[] = [];
  await page.route("**/api/transactions/", async route => {
    if (route.request().method() !== "POST") return route.continue();
    writes.push(route.request().postDataJSON().idempotency_key);
    if (writes.length > 1) return route.continue();
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    await route.fulfill({status: 200, contentType: "application/json", body: "{"});
  });
  await repeat();
  await dialog.getByRole("button", {name: "Cancelar"}).click();
  await expect(dialog).toHaveCount(0);
  expect(writes).toEqual([]);
  await repeat();
  await save.click();
  await expect(dialog.getByRole("alert")).toBeVisible();
  const retried = waitForAppRefresh(page);
  await save.click();
  await retried;
  await expect(rows).toHaveCount(2);
  await expect(rows.filter({hasText: /12,00/})).toHaveCount(1);
  await expect(rows.filter({hasText: /14,00/})).toHaveCount(1);
  expect(writes).toHaveLength(2);
  expect(writes[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(writes[1]).toBe(writes[0]);
}));

test("El filtro de escritorio conserva la búsqueda, el borrador y los movimientos al redimensionar", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=transactions");
  await expect(ledgerRows(page).first()).toBeVisible();
  const opener = page.locator(".transactions-tools__filters");
  await opener.press("Enter");
  const filter = page.locator("dialog:has(.transactions-filter-form)");
  await expect(filter).toHaveAttribute("data-inline", "true");
  await expect(ledgerRows(page).first()).toBeInViewport();
  const concept = filter.locator('input[type="text"]');
  await concept.fill("Borrador");
  await page.setViewportSize({width: 390, height: 844});
  await expect(page.locator("dialog:modal .transactions-filter-form")).toBeVisible();
  await expect(concept).toHaveValue("Borrador");
  await page.setViewportSize({width: 1440, height: 900});
  await expect(filter).toHaveAttribute("data-inline", "true");
  await expect(concept).toHaveValue("Borrador");
  await concept.fill("");
  await page.locator("#transactions-query").fill("E2E");
  await filter.locator('button[type="submit"]').press("Enter");
  await expect(filter).toHaveCount(0);
  await expect(page.locator("#transactions-query")).toHaveValue("E2E");
  await expect(ledgerRows(page).first()).toBeVisible();
  const totals = page.locator(".transactions-tools__desktop button").first();
  await totals.press("Enter");
  await expect(page.locator(".transactions-totals[open]:not(:modal)")).toBeVisible();
  await expect(ledgerRows(page).first()).toBeInViewport();
  await page.keyboard.press("Escape");
  await expect(totals).toBeFocused();
});

test("PC protege el borrador de traspaso en las cuatro salidas y distingue datos revertidos", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=transactions");
  const open = async () => {
    await ledgerMenu(page).click();
    await page.getByRole("button", {name: "Registrar traspaso", exact: true}).click();
  };
  await open();
  const dialog = page.getByRole("dialog", {name: "Nuevo traspaso"});
  const amount = dialog.getByLabel("Importe");
  const concept = dialog.getByLabel("Concepto");
  const initial = await concept.inputValue();
  await amount.fill("93,41");
  await concept.fill("Prueba");
  const prompt = page.getByRole("dialog", {name: "¿Descartar este traspaso?"});
  for (const exit of [
    () => page.mouse.click(10, 10),
    () => page.keyboard.press("Escape"),
    () => dialog.locator(".ui-sheet__close").click(),
    () => dialog.getByRole("button", {name: "Cancelar"}).click(),
  ]) {
    await exit();
    await expect(prompt.getByRole("button", {name: "Seguir editando"})).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(amount).toHaveValue("93.41");
    await expect(concept).toHaveValue("Prueba");
  }
  await amount.fill("");
  await concept.fill(initial);
  await page.keyboard.press("Escape");
  await expect(ledgerMenu(page)).toBeFocused();
  await open();
  await dialog.getByLabel("Notas").fill("Borrador");
  await page.keyboard.press("Escape");
  await prompt.getByRole("button", {name: "Descartar traspaso"}).click();
  await expect(ledgerMenu(page)).toBeFocused();
  await open();
  await expect(dialog.getByLabel("Notas")).toHaveValue("");
});

test("PC distingue cerrar Acciones de cancelar la selección", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 800});
  await openApp(page, "/?tab=transactions");
  await selectRows(page);
  const rows = ledgerRows(page).getByRole("checkbox");
  const actions = page.getByRole("button", {name: "Acciones", exact: true});
  for (const count of [1, 2]) {
    await rows.nth(count - 1).check();
    await actions.press("Enter");
    const dialog = page.getByRole("dialog", {name: count === 1 ? "Acciones para 1 movimiento" : "Acciones para 2 movimientos"});
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("button", {name: /Cancelar/})).toHaveCount(0);
    await page.keyboard.press("Escape");
    await expect(actions).toBeFocused();
    await expect(rows.first()).toBeChecked();
  }
  await page.getByRole("button", {name: "Cancelar selección"}).click();
  await expect(ledgerMenu(page)).toBeFocused();
});
