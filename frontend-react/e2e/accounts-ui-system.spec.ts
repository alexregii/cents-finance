import type {Locator, Page} from "playwright/test";
import {controlGeometry} from "./dashboard-helpers";
import {expect, focusMotionPairwiseStates, openApp, appStep, submitAgain, test, toggleAmounts} from "./helpers";

const accountFocusViewports = [{label: "móvil", width: 390, height: 844}, {label: "desktop", width: 1280, height: 900}] as const;

function assignedBrowser(viewport: {width: number}, reducedMotion: boolean) {
  return (viewport.width <= 480) !== reducedMotion ? "@chromium-only" : "@webkit-only";
}

const scenarioTimeout = 30_000;
const accountPairwiseScenarios = focusMotionPairwiseStates(accountFocusViewports);

function motionScenarios(viewports: readonly {label: string; width: number; height: number}[]) {
  return viewports.flatMap((viewport) => [false, true].map((reducedMotion) => ({viewport, reducedMotion})));
}

const accountMotionScenarios = motionScenarios(accountFocusViewports);

function addAccountStep(browserTag: "@chromium-only" | "@webkit-only", title: string, run: (page: Page) => Promise<void>) {
  test(`Cuentas conserva flujos, foco y estabilidad de interfaz ${browserTag} — ${title}`, appStep(scenarioTimeout, run));
}

function addAccountMatrix<Scenario extends {
  viewport: {label: string; width: number; height: number};
  reducedMotion: boolean;
  input?: string;
}>(title: string, scenarios: readonly Scenario[], run: (scenario: Scenario, page: Page) => Promise<void>) {
  for (const scenario of scenarios) {
    const {viewport, input, reducedMotion} = scenario;
    const browserTag = assignedBrowser(viewport, reducedMotion);
    const stepTitle = `${title}: ${[viewport.label, input, reducedMotion ? "movimiento reducido" : "movimiento normal"].filter(Boolean).join(" / ")}`;
    addAccountStep(browserTag, stepTitle, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
      await run(scenario, page);
    });
  }
}

function requestGate() {
  let release!: () => void;
  let start!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  const started = new Promise<void>((resolve) => { start = resolve; });
  return {release, start, released, started};
}

async function checkPendingEditor(
  submit: Locator, nameInput: Locator, requestCount: () => number,
  failure: ReturnType<typeof requestGate>, phase: string,
) {
  try {
    await expect(submit).toBeFocused();
    await expect(submit).not.toHaveAttribute("disabled");
    await expect(submit).toHaveAttribute("aria-disabled", "true");
    await expect(submit).toHaveAttribute("aria-busy", "true");
    await expect(nameInput).toHaveAttribute("readonly", "");
    const pendingBox = await submit.boundingBox();
    if (!pendingBox) throw new Error(`El botón Guardar cuenta no está visible durante ${phase}.`);
    await submit.page().mouse.click(pendingBox.x + pendingBox.width / 2, pendingBox.y + pendingBox.height / 2);
    expect(requestCount()).toBe(1);
    return pendingBox.y;
  } finally {
    failure.release();
  }
}

function stableControlGeometry(page: Page) {
  return controlGeometry(page, ".ui-button, .ui-icon-button, .ui-text-button, .ui-input, .ui-select", ".button, .icon-button, .text-button");
}

test("Cuentas consume controles estables en móvil y desktop @chromium-only", {tag: "@app-critical"}, async ({page}, testInfo) => {

  for (const width of [320, 390, 1024]) {
    await page.setViewportSize({width, height: 900});
    await openApp(page, "/?tab=accounts");
    await expect(page.getByRole("region", {name: "Resumen de cuentas"})).toBeVisible();
    await expect(page.locator('#main-content [aria-busy="true"]')).toHaveCount(0);

    const geometry = await stableControlGeometry(page);
    expect(geometry.legacyControls).toBe(0);
    expect(geometry.heights.length).toBeGreaterThan(0);
    expect(geometry.heights.every((height) => height >= 44)).toBe(true);
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);
    await expect(page.getByText("2 activas", {exact: true})).toHaveCount(1);

    if (width <= 390) {
      const accountPanel = page.getByRole("dialog", {name: "Nueva cuenta manual"});
      await expect(accountPanel).toHaveCount(0);
      await expect(page.locator(".accounts-view details")).toHaveCount(0);
      await page.screenshot({path: testInfo.outputPath(`accounts-registry-${width}.png`), fullPage: false});
      await page.emulateMedia({reducedMotion: "reduce"});
      await page.getByRole("button", {name: "Añadir cuenta"}).click();
      await expect(page.getByLabel("Nombre")).toHaveClass(/ui-input/);
      await expect(page.getByLabel("Tipo")).toHaveClass(/ui-select/);
      await expect(page.getByLabel("Saldo inicial")).toHaveClass(/ui-input/);
      await expect.poll(async () => {
        const formGeometry = await stableControlGeometry(page);
        return {shortControls: formGeometry.heights.filter((height) => height < 44), overflow: Math.max(0, formGeometry.documentWidth - width)};
      }).toEqual({shortControls: [], overflow: 0});
      await page.screenshot({path: testInfo.outputPath(`accounts-form-${width}.png`), fullPage: false});
      await accountPanel.getByRole("button", {name: "Cerrar editor de cuenta"}).click();
      await expect(accountPanel.getByLabel("Nombre")).toBeHidden();
    }
  }

});

addAccountStep("@chromium-only", "separa la carga de otro archivo de la revisión de filas CSV pendientes", async (page) => {
  await page.setViewportSize({width: 320, height: 700});
  await openApp(page, "/?tab=accounts");
  await page.getByRole("button", {name: /Archivos CSV.*filas pendientes/}).click();
  await expect(page.getByRole("region", {name: "Importaciones CSV"})).toBeFocused();
  await page.goBack();
  await page.getByRole("button", {name: "Importar CSV", exact: true}).click();
  await expect(page).toHaveURL(/focus=csv-import/);
  await expect(page.getByLabel("Archivo CSV", {exact: true})).toBeFocused();
  await page.getByRole("button", {name: "Cerrar carga CSV"}).click();
});

test("los nombres largos de banca caben con la letra al doble y dejan Más al alcance", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.addInitScript(() => localStorage.setItem("app.locale.v1", "de"));
  await openApp(page, "/?tab=accounts");
  const heading = page.locator("#bank-connections-title");
  await expect(heading).toHaveText("Bankverbindungen");
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const actions = page.locator(".connection-main button");
  await expect(actions.first()).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBe(320);
  for (const element of [heading, ...await actions.all()]) {
    expect(await element.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const bounds = node.getBoundingClientRect();
      return [...range.getClientRects()].every(rect => rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1);
    })).toBe(true);
  }
  const more = page.locator(".bottom-nav button").last();
  await expect(more).toBeInViewport({ratio: 1});
  await more.click();
  await expect(page.locator("#more-sheet")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(more).toBeFocused();
});

test("sin banca disponible Cuentas da prioridad a los saldos y mantiene las acciones de CSV", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.review.has_banking_configured = false;
    payload.review.bank_pending_count = 0;
    payload.connections = [];
    payload.can_setup_bank = false;
    await route.fulfill({response, json: payload});
  });
  await openApp(page, "/?tab=accounts");
  const bank = page.getByRole("region", {name: "Banca conectada"});
  const imports = page.getByRole("region", {name: "Importaciones", exact: true});
  const accounts = page.getByRole("region", {name: "Saldos por cuenta"});
  await expect(bank).toContainText("aún no está configurada");
  expect((await accounts.boundingBox())!.width).toBeGreaterThan((await imports.boundingBox())!.width);
  expect((await bank.boundingBox())!.y).toBeGreaterThan((await imports.boundingBox())!.y);
  await expect(imports.getByRole("button", {name: /Archivos CSV.*filas pendientes/})).toBeVisible();
  await page.setViewportSize({width: 390, height: 844});
  await expect(bank.getByRole("heading")).toBeVisible();
  expect((await bank.boundingBox())!.y).toBeLessThan((await imports.boundingBox())!.y);
  await page.setViewportSize({width: 1024, height: 768});
  await imports.getByRole("button", {name: "Importar CSV", exact: true}).click();
  await expect(page.getByLabel("Archivo CSV", {exact: true})).toBeFocused();
});

test("la lista de Cuentas alinea los saldos y permite volver a la misma cuenta", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.accounts[0].name = "Cuenta de gastos compartidos y suministros de la vivienda habitual";
    payload.accounts[0].balance = -999999999999.99;
    await route.fulfill({response, json: payload});
  });
  await openApp(page, "/?tab=accounts");
  const cards = page.locator(".account-card-detail");
  const list = page.getByRole("button", {name: "Ver lista"});
  const showCards = page.getByRole("button", {name: "Ver tarjetas"});
  await expect(cards).toHaveCount(2);
  const initial = (await cards.last().boundingBox())!.height;
  await list.press("Enter");
  await expect(showCards).toBeFocused();
  await page.evaluate(() => document.fonts.ready);
  const balances = cards.locator(".ui-money-amount");
  const edges = await balances.evaluateAll((items) => items.map((item) => item.getBoundingClientRect().right));
  expect(edges[0]).toBeCloseTo(edges[1]);
  expect(await cards.evaluateAll((rows) => rows.every((row) => row.scrollWidth <= row.clientWidth + 1))).toBe(true);
  await expect(balances.first()).toHaveCSS("white-space", "nowrap");
  expect((await cards.last().boundingBox())!.height).toBeLessThan(initial);
  await cards.last().press("Enter");
  await page.locator(".account-detail-open-ledger").press("Enter");
  await expect(page).toHaveURL(/tab=transactions/);
  await page.goBack();
  await page.getByRole("button", {name: "Volver a cuentas"}).press("Enter");
  await expect(cards.last()).toBeFocused();
  await expect(showCards).toBeVisible();
  await page.setViewportSize({width: 390, height: 844});
  await expect(showCards).toBeHidden();
  await expect(cards.last()).toHaveCSS("flex-direction", "column");
  await page.setViewportSize({width: 1024, height: 768});
  await showCards.press("Enter");
  await expect(list).toBeFocused();
  expect((await cards.last().boundingBox())!.height).toBeCloseTo(initial);
});

test("al corregir un nombre largo se conserva el borrador y solo se guarda la edición válida", async ({page}) => {
  await openApp(page, "/?tab=accounts");
  await page.getByRole("button", {name: "Acciones de Cuenta diaria E2E"}).click();
  await page.getByRole("button", {name: "Editar", exact: true}).click();
  const field = page.getByRole("textbox", {name: "Nombre", exact: true});
  const balance = page.getByLabel("Saldo inicial");
  const save = page.getByRole("button", {name: "Guardar cuenta"});
  const valid = "Casa ".repeat(15) + "2026🏠";
  const updates: string[] = [];
  page.on("request", (req) => {if (req.method() === "PATCH") updates.push(req.url());});
  await page.setViewportSize({width: 320, height: 640});
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await balance.fill("45.63");
  await field.fill(valid + "x");
  await save.scrollIntoViewIfNeeded();
  await save.press("Enter");
  await expect(field).toBeFocused();
  await expect(field).toBeInViewport({ratio: 1});
  await expect(page.getByRole("alert").filter({hasText: "80 caracteres"})).toBeInViewport();
  await expect(field).toHaveValue(valid + "x");
  await expect(field).toHaveAccessibleDescription(/80 caracteres/);
  await expect(balance).toHaveValue("45.63");
  expect(updates).toHaveLength(0);
  await field.fill(valid);
  await expect(field).not.toHaveAttribute("aria-invalid");
  await save.press("Enter");
  await expect(page.getByRole("button", {name: `Abrir detalle de ${valid}`})).toBeVisible();
  expect(updates).toHaveLength(1);
});

test("una cuenta inactiva se puede recuperar sin mezclar su saldo con el total", async ({page}, testInfo) => {
  await page.setViewportSize(testInfo.project.name === "webkit" ? {width: 375, height: 667} : {width: 1280, height: 800});
  await openApp(page, "/?tab=accounts");
  const name = "Reserva en pausa";
  const total = page.getByRole("region", {name: "Resumen de cuentas"}).locator("dd");
  await expect(total).toBeVisible();
  const original = await total.innerText();
  await page.getByRole("button", {name: "Añadir cuenta"}).click();
  await page.getByLabel("Nombre").fill(name);
  await page.getByLabel("Saldo inicial").fill("45.63");
  const active = page.getByRole("checkbox", {name: "Cuenta activa"});
  const save = page.getByRole("button", {name: "Guardar cuenta"});
  await active.uncheck();
  // Closing the dialog under the pointer can start a Review preload on mobile.
  await save.press("Enter");
  await expect(page.getByText("Cuenta creada.", {exact: true})).toBeVisible();
  const inactive = page.locator(".inactive-accounts");
  const card = inactive.locator(".account-card").filter({hasText: name});
  await expect(card).toBeVisible();
  await expect(total).toHaveText(original, {useInnerText: true});
  await page.reload();
  await expect(inactive.getByRole("heading", {name: /Cuentas inactivas/})).toBeVisible();
  await expect(card).toBeVisible();
  await expect(total).toHaveText(original, {useInnerText: true});
  const detail = card.getByRole("button", {name: `Abrir detalle de ${name}`});
  await detail.click();
  await expect(page.locator(".account-detail-identity")).toContainText("Inactiva");
  await page.getByRole("button", {name: "Volver a cuentas"}).click();
  await expect(detail).toBeFocused();
  await expect(detail).toBeInViewport();
  await expect(total).toHaveText(original, {useInnerText: true});
  await card.getByRole("button", {name: `Acciones de ${name}`}).click();
  await card.getByRole("button", {name: "Editar", exact: true}).click();
  await expect(active).not.toBeChecked();
  await active.check();
  await save.click();
  await expect(page.locator(".accounts-registry > .account-grid").getByRole("button", {name: `Abrir detalle de ${name}`})).toBeVisible();
  await expect(card).toHaveCount(0);
  await expect(total).not.toHaveText(original, {useInnerText: true});
});

addAccountMatrix("Añadir cuenta traslada el foco al formulario", accountPairwiseScenarios, async ({input}, page) => {
  await openApp(page, "/?tab=accounts");
  const addAccount = page.getByRole("button", {name: "Añadir cuenta"});
  await addAccount.scrollIntoViewIfNeeded();
  await addAccount.focus();
  const openingScroll = await page.evaluate(() => window.scrollY);
  if (input === "teclado") await addAccount.press("Enter");
  else await addAccount.click();
  const nameInput = page.getByLabel("Nombre");
  await expect(addAccount).toHaveAttribute("aria-haspopup", "dialog");
  await expect(page.getByRole("dialog", {name: "Nueva cuenta manual"})).toBeVisible();
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toBeInViewport();
  expect(await page.evaluate(() => window.scrollY)).toBe(openingScroll);
  await page.keyboard.press("Escape");
  await expect(addAccount).toBeFocused();
  await expect(nameInput).toBeHidden();
  expect(await page.evaluate(() => window.scrollY)).toBe(openingScroll);

  const accountCard = page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).first();
  await accountCard.scrollIntoViewIfNeeded();
  await accountCard.getByRole("button", {name: "Acciones de Cuenta diaria E2E"}).click();
  await accountCard.getByRole("button", {name: "Editar", exact: true}).click();
  await expect(nameInput).toHaveValue("Cuenta diaria E2E");
  await expect(nameInput).toBeFocused();
  await expect(nameInput).toBeInViewport();
  await page.getByRole("button", {name: "Cerrar editor de cuenta"}).click();
  await expect(accountCard.getByRole("button", {name: "Acciones de Cuenta diaria E2E"})).toBeFocused();
});

addAccountMatrix("Sincronización bancaria conserva foco y ancla", accountMotionScenarios, async (_, page) => {
  let serverSyncStatus = "idle";
  let bootstrapPayload: Promise<Record<string, unknown>> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    bootstrapPayload ||= route.fetch().then((response) => response.json() as Promise<Record<string, unknown>>);
    const payload = JSON.parse(JSON.stringify(await bootstrapPayload)) as {
      accounts: {active: boolean}[];
      connections: Array<Record<string, unknown>>;
    };
    payload.connections = [{
      id: 444,
      bank_name: "Banco Estable E2E",
      bank_country: "ES",
      status: "connected",
      status_display: "Conectado",
      sync_status: serverSyncStatus,
      sync_status_display: serverSyncStatus === "syncing" ? "Sincronizando" : "Sincronizado",
      sync_started_at: "",
      sync_started_at_display: "",
      last_synced_at: "",
      last_synced_at_display: "Nunca",
      last_error: "",
      authorized_until: "",
      accounts: payload.accounts.filter(account => account.active).slice(0, 1),
    }];
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(payload)});
  });

  let requestCount = 0;
  const failure = requestGate();
  const success = requestGate();
  await page.route("**/api/bank-connections/444/sync/async/", async (route) => {
    expect(route.request().method()).toBe("POST");
    requestCount += 1;
    if (requestCount === 1) {
      failure.start();
      await failure.released;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo sincronizar el banco."})});
      return;
    }
    success.start();
    await success.released;
    serverSyncStatus = "syncing";
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true})});
  });

  await openApp(page, "/?tab=accounts");
  const row = page.locator(".connection-row").filter({hasText: "Banco Estable E2E"});
  await expect(row).toContainText("Sin sincronizaciones completadas");
  await expect(row.locator(".accounts-origin")).toContainText("Banco Estable E2E");
  const sync = page.getByRole("button", {name: "Sincronizar Banco Estable E2E"});
  await sync.scrollIntoViewIfNeeded();
  await sync.focus();
  const initialTop = await sync.evaluate((element) => element.getBoundingClientRect().top);
  await sync.press("Enter");
  await failure.started;
  await expect(sync).toBeFocused();
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(sync).toHaveAttribute("aria-disabled", "true");
  expect(await sync.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await sync.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(1);
  failure.release();

  const alert = row.getByRole("alert");
  await expect(alert).toContainText("No se pudo sincronizar el banco.");
  await expect(sync).toBeFocused();
  await expect(sync).not.toHaveAttribute("aria-busy", "true");
  const errorTop = await sync.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(errorTop - initialTop)).toBeLessThan(1.5);

  await sync.press("Enter");
  await success.started;
  expect(requestCount).toBe(2);
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(alert).toHaveCount(0);
  success.release();

  await expect(page.getByRole("status").filter({hasText: "Sincronización solicitada."})).toBeVisible();
  await expect(row.getByRole("status")).toHaveText("Sincronizando…");
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(sync).toBeFocused();
  await sync.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(2);
});

addAccountMatrix("Desconectar banco conserva el diálogo y permite reintentar", accountPairwiseScenarios, async ({input}, page) => {
  let connectionPresent = true;
  let bootstrapPayload: Promise<Record<string, unknown>> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    bootstrapPayload ||= route.fetch().then((response) => response.json() as Promise<Record<string, unknown>>);
    const payload = JSON.parse(JSON.stringify(await bootstrapPayload)) as {connections: Array<Record<string, unknown>>};
    payload.connections = connectionPresent ? [{
      id: 444,
      bank_name: "Banco Estable E2E",
      bank_country: "ES",
      status: "connected",
      status_display: "Conectado",
      sync_status: "idle",
      sync_status_display: "Sincronizado",
      sync_started_at: "",
      sync_started_at_display: "",
      last_synced_at: "",
      last_synced_at_display: "Nunca",
      last_error: "",
      authorized_until: "",
      accounts: [],
    }] : [];
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(payload)});
  });

  let requestCount = 0;
  const failure = requestGate();
  const success = requestGate();
  await page.route("**/api/bank-connections/444/disconnect/", async (route) => {
    expect(route.request().method()).toBe("POST");
    requestCount += 1;
    if (requestCount === 1) {
      failure.start();
      await failure.released;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo confirmar la revocación remota. El estado local no ha cambiado; puedes volver a intentarlo."})});
      return;
    }
    success.start();
    await success.released;
    connectionPresent = false;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true})});
  });

  await openApp(page, "/?tab=accounts");
  const row = page.locator(".connection-row").filter({hasText: "Banco Estable E2E"});
  await expect(row).toContainText("Sin cuentas vinculadas");
  await expect(row.locator(".accounts-origin")).toContainText("Banco Estable E2E");
  await row.getByRole("button", {name: "Desconectar Banco Estable E2E"}).click();
  const dialog = page.getByRole("dialog", {name: "¿Desconectar Banco Estable E2E?"});
  const confirm = dialog.locator(".confirm-dialog-actions .ui-button--danger");
  await expect(confirm).toBeVisible();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const panelTopBefore = await page.locator("#bank-connections").evaluate((element) => element.getBoundingClientRect().top);
  if (input === "teclado") await confirm.press("Enter");
  else await confirm.click();
  await failure.started;
  await expect(confirm).toHaveAttribute("aria-busy", "true");
  await expect(confirm).toHaveAttribute("aria-disabled", "true");
  expect(await confirm.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await confirm.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(1);
  failure.release();

  const alert = dialog.getByRole("alert");
  await expect(alert).toContainText("No se pudo confirmar la revocación remota. El estado local no ha cambiado; puedes volver a intentarlo.");
  await expect(dialog).toBeVisible();
  await expect(confirm).toBeFocused();
  await expect(confirm).not.toHaveAttribute("aria-busy", "true");
  await expect(confirm).toBeInViewport();
  await expect(row).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

  if (input === "teclado") await confirm.press("Enter");
  else await confirm.click();
  await success.started;
  expect(requestCount).toBe(2);
  await expect(confirm).toHaveAttribute("aria-busy", "true");
  await expect(alert).toHaveCount(0);
  success.release();

  await expect(dialog).not.toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.locator("#main-content:focus, #main-content :focus")).toBeVisible();
  await expect(page.locator("#bank-connections").getByRole("status")).toHaveText("Conexión bancaria desconectada.");
  const finalMetrics = await page.evaluate(() => ({scrollY: window.scrollY, panelTop: document.getElementById("bank-connections")?.getBoundingClientRect().top}));
  expect(finalMetrics.scrollY, JSON.stringify({scrollBefore, panelTopBefore, finalMetrics})).toBe(scrollBefore);
  expect(finalMetrics.panelTop).toBeCloseTo(panelTopBefore, 1);
});

addAccountMatrix("Autorización bancaria conserva foco y permite reintentar", accountPairwiseScenarios, async ({input}, page) => {
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as {review: {has_banking_configured: boolean}};
    payload.review.has_banking_configured = true;
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  let directoryRequests = 0;
  let authorizationRequests = 0;
  const directoryFailure = requestGate();
  const directorySuccess = requestGate();
  const authorizationFailure = requestGate();
  const authorizationSuccess = requestGate();
  await page.route("**/api/bank-connect/**", async (route) => {
    if (route.request().method() === "GET") {
      directoryRequests += 1;
      if (directoryRequests === 1) {
        directoryFailure.start();
        await directoryFailure.released;
        await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo cargar el directorio bancario."})});
        return;
      }
      directorySuccess.start();
      await directorySuccess.released;
      const country = directoryRequests === 2 ? "ES" : "FR";
      const banks = [{name: "Banco Estable E2E", country}];
      if (country === "FR") {
        for (let i = 1; i <= 12; i++) banks.push({name: `Banque ${i}`, country});
      }
      await route.fulfill({json: {ok: true, configured: true, countries: ["ES", "FR"], country, banks}});
      return;
    }
    expect(route.request().method()).toBe("POST");
    authorizationRequests += 1;
    const input = route.request().postDataJSON() as {return_to: string};
    expect(input).toMatchObject({bank_country: "FR", bank_name: "Banco Estable E2E"});
    expect(input.return_to).toBe(`${new URL(page.url()).origin}/?tab=accounts`);
    if (authorizationRequests === 1) {
      authorizationFailure.start();
      await authorizationFailure.released;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo autorizar con el banco."})});
      return;
    }
    authorizationSuccess.start();
    await authorizationSuccess.released;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, url: "https://bank.example.test/authorize?state=e2e"})});
  });
  await page.route("https://bank.example.test/**", (route) => route.fulfill({status: 200, contentType: "text/html", body: "<title>Bank authorization</title>"}));

  await openApp(page, "/?tab=accounts");
  const panel = page.locator("#bank-connections");
  const openBank = panel.getByRole("button", {name: /Conectar (otro )?banco$/});
  const closeBank = panel.getByRole("button", {name: "Cerrar conexión bancaria"});
  await openBank.focus();
  if (input === "teclado") await openBank.press("Enter");
  else await openBank.click();
  await directoryFailure.started;
  await expect(closeBank).toBeFocused();
  await expect(panel.locator('[aria-busy="true"]')).toBeVisible();
  const directoryScroll = await page.evaluate(() => window.scrollY);
  directoryFailure.release();

  await expect(panel.getByRole("alert")).toContainText("No se pudo cargar el directorio bancario.");
  const retryDirectory = panel.getByRole("button", {name: /Reintentar carga de bancos|Cargando bancos/});
  await expect(retryDirectory).toBeVisible();
  await expect(closeBank).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(directoryScroll);
  if (input === "teclado") {
    await retryDirectory.focus();
    await retryDirectory.press("Enter");
  } else await retryDirectory.click();
  await directorySuccess.started;
  await expect(retryDirectory).toHaveAttribute("aria-busy", "true");
  await expect(retryDirectory).toHaveAttribute("aria-disabled", "true");
  expect(await retryDirectory.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await expect(retryDirectory).toBeFocused();
  directorySuccess.release();
  const bankSelect = panel.getByRole("combobox", {name: "Banco", exact: true});
  await expect(bankSelect).toHaveValue("Banco Estable E2E");
  await expect(bankSelect).toBeFocused();
  const country = panel.getByRole("combobox", {name: "País del banco"});
  await expect(country).toHaveValue("ES");
  const changed = page.waitForRequest(req => req.url().endsWith("/api/bank-connect/?country=FR"));
  await country.selectOption("FR");
  await changed;
  await expect(country).toHaveValue("FR");
  const options = bankSelect.locator("option");
  await expect(options).toHaveCount(13);
  await panel.getByRole("searchbox", {name: "Buscar banco"}).fill("estable");
  await expect(options).toHaveText(["Banco Estable E2E"]);
  await expect(bankSelect).toHaveValue("Banco Estable E2E");

  const submit = panel.getByRole("button", {name: /Autorizar con mi banco|Redirigiendo/});
  await submit.focus();
  const submitTop = (await submit.boundingBox())?.y;
  const submitScroll = await page.evaluate(() => window.scrollY);
  if (input === "teclado") await submit.press("Enter");
  else await submit.click();
  await authorizationFailure.started;
  await expect(submit).toHaveAttribute("aria-busy", "true");
  await expect(submit).toHaveAttribute("aria-disabled", "true");
  expect(await submit.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  const form = submit.locator("xpath=ancestor::form");
  await form.evaluate(submitAgain);
  expect(authorizationRequests).toBe(1);
  await expect(submit).toBeFocused();
  authorizationFailure.release();

  await expect(form.getByRole("alert")).toContainText("No se pudo autorizar con el banco.");
  await expect(bankSelect).toHaveValue("Banco Estable E2E");
  await expect(submit).toBeFocused();
  await expect(submit).not.toHaveAttribute("aria-busy", "true");
  expect(await page.evaluate(() => window.scrollY)).toBe(submitScroll);
  expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);

  if (input === "teclado") await submit.press("Enter");
  else await submit.click();
  await authorizationSuccess.started;
  expect(authorizationRequests).toBe(2);
  await expect(submit).toHaveAttribute("aria-busy", "true");
  authorizationSuccess.release();
  await page.waitForURL("https://bank.example.test/authorize?state=e2e");
  await expect(page).toHaveTitle("Bank authorization");
});

addAccountMatrix("Alta de cuenta conserva foco y borrador", accountMotionScenarios, async ({reducedMotion}, page) => {
  await page.clock.install();
  let accountTemplate: Record<string, unknown> | null = null;
  let createdAccount: Record<string, unknown> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as {accounts: Array<Record<string, unknown>>};
    accountTemplate ||= payload.accounts[0] || null;
    if (createdAccount) payload.accounts = [...payload.accounts.filter((account) => account.id !== createdAccount?.id), createdAccount];
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  let requestCount = 0;
  const failure = requestGate();
  const success = requestGate();
  await page.route("**/api/accounts/", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    requestCount += 1;
    if (requestCount === 1) {
      failure.start();
      await failure.released;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo crear la cuenta."})});
      return;
    }
    const input = route.request().postDataJSON() as Record<string, unknown>;
    if (!accountTemplate) throw new Error("Falta la plantilla de cuenta de la fixture.");
    const openingBalance = Number(input.opening_balance) || 0;
    createdAccount = {
      ...accountTemplate,
      id: 999999,
      name: input.name,
      kind: input.kind,
      kind_display: input.kind === "savings" ? "Cuenta de ahorro" : "Cuenta corriente",
      opening_balance: openingBalance,
      balance: openingBalance,
      color: input.color,
      active: input.active,
      bank_link: null,
    };
    success.start();
    await success.released;
    await route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({ok: true, account: createdAccount})});
  });

  await openApp(page, "/?tab=accounts");
  await page.getByRole("button", {name: "Añadir cuenta"}).click();
  const nameInput = page.getByLabel("Nombre");
  await nameInput.fill("Cuenta temporal de estabilidad");
  const submit = page.getByRole("button", {name: "Guardar cuenta"});
  const accountCountBefore = await page.locator(".account-card").count();
  await submit.evaluate((element) => element.scrollIntoView({block: "center", behavior: "auto"}));
  await submit.focus();
  await submit.press("Enter");
  await failure.started;
  const submitTopDuringFailure = await checkPendingEditor(submit, nameInput, () => requestCount, failure, "el envío");

  await expect(page.getByRole("alert")).toContainText("No se pudo crear la cuenta.");
  await expect(nameInput).toHaveValue("Cuenta temporal de estabilidad");
  await expect(nameInput).not.toHaveAttribute("readonly");
  await expect(page.locator(".account-card")).toHaveCount(accountCountBefore);
  await expect(submit).toBeFocused();
  await expect(submit).not.toHaveAttribute("aria-disabled");
  const submitTopAfterError = await submit.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(submitTopAfterError - submitTopDuringFailure)).toBeLessThanOrEqual(5);

  await submit.press("Enter");
  await success.started;
  try {
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAttribute("aria-busy", "true");
    expect(requestCount).toBe(2);
    // A real WebKit frame can take longer than the 180 ms entry animation.
    await page.clock.pauseAt(await page.evaluate(() => Date.now() + 1000));
    await page.evaluate((name) => {
      const probe = window as Window & {accountEntryOpacities?: number[]; accountEntryFinished?: Promise<void>};
      const opacities: number[] = [];
      probe.accountEntryOpacities = opacities;
      probe.accountEntryFinished = new Promise<void>((resolve) => {
        let frames = 0;
        const sample = () => {
          const card = [...document.querySelectorAll<HTMLElement>(".account-card-layout")].find((element) => element.textContent?.includes(name));
          if (card) {
            // Native opacity animations use the browser timeline, outside Playwright's clock.
            if (frames === 2) {
              for (const animation of card.getAnimations()) {
                const effect = animation.effect;
                if (effect instanceof KeyframeEffect && effect.getKeyframes().some(frame => frame.opacity !== undefined)) {
                  animation.currentTime = Number(effect.getTiming().duration) / 4;
                }
              }
            }
            opacities.push(Number.parseFloat(getComputedStyle(card).opacity));
            if (frames++ >= 30) {
              resolve();
              return;
            }
          }
          requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
      });
    }, "Cuenta temporal de estabilidad");
  } finally {
    success.release();
  }

  const newAccount = page.locator(".account-card").filter({hasText: "Cuenta temporal de estabilidad"});
  await expect(newAccount).toBeVisible();
  await page.clock.runFor(32 * 16);
  await expect(page.locator(".account-card")).toHaveCount(accountCountBefore + 1);
  await expect(page.getByText("Cuenta creada.", {exact: true})).toBeVisible();
  await expect(page.getByRole("dialog", {name: "Nueva cuenta manual"})).toBeHidden();
  await expect(page.getByRole("button", {name: "Añadir cuenta"})).toBeFocused();
  await page.evaluate(async () => await (window as Window & {accountEntryFinished?: Promise<void>}).accountEntryFinished);
  const opacities = await page.evaluate(() => (window as Window & {accountEntryOpacities?: number[]}).accountEntryOpacities || []);
  expect(opacities).toHaveLength(31);
  const intermediateOpacities = opacities.filter((opacity) => opacity > 0.01 && opacity < 0.99);
  if (reducedMotion) expect(intermediateOpacities).toHaveLength(0);
  else expect(intermediateOpacities.length).toBeGreaterThan(0);
  const layout = page.locator(".account-card-layout").filter({has: newAccount});
  await layout.evaluate(async (card) => {
    await Promise.allSettled(card.getAnimations().map((animation) => animation.finished));
  });
  await expect(layout).toHaveCSS("opacity", "1");
});

addAccountMatrix("Edición de cuenta conserva foco y borrador", accountMotionScenarios, async (_, page) => {
  let accountTemplate: Record<string, unknown> | null = null;
  let updatedAccount: Record<string, unknown> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as {accounts: Array<Record<string, unknown>>};
    accountTemplate ||= payload.accounts.find((account) => account.name === "Cuenta diaria E2E") || payload.accounts[0] || null;
    const edited = updatedAccount;
    if (edited) payload.accounts = payload.accounts.map((account) => account.id === edited.id ? edited : account);
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  let requestCount = 0;
  const failure = requestGate();
  const success = requestGate();
  await page.route("**/api/accounts/**", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    expect(new URL(route.request().url()).pathname).toBe("/api/accounts/1/");
    requestCount += 1;
    if (requestCount === 1) {
      failure.start();
      await failure.released;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo actualizar la cuenta."})});
      return;
    }
    const input = route.request().postDataJSON() as Record<string, unknown>;
    if (!accountTemplate) throw new Error("Falta la plantilla de cuenta de la fixture.");
    updatedAccount = {...accountTemplate, ...input};
    success.start();
    await success.released;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, account: updatedAccount})});
  });

  await openApp(page, "/?tab=accounts");
  const accountCard = page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).first();
  await accountCard.getByRole("button", {name: "Acciones de Cuenta diaria E2E"}).click();
  await accountCard.getByRole("button", {name: "Editar", exact: true}).click();
  const nameInput = page.getByLabel("Nombre");
  await expect(nameInput).toHaveValue("Cuenta diaria E2E");
  await nameInput.fill("Cuenta diaria E2E editada");
  const submit = page.getByRole("button", {name: "Guardar cuenta"});
  await submit.evaluate((element) => element.scrollIntoView({block: "center", behavior: "auto"}));
  await submit.focus();
  await submit.click();
  await failure.started;
  const submitTopDuringFailure = await checkPendingEditor(submit, nameInput, () => requestCount, failure, "la edición");

  await expect(page.getByRole("alert")).toContainText("No se pudo actualizar la cuenta.");
  await expect(nameInput).toHaveValue("Cuenta diaria E2E editada");
  await expect(nameInput).not.toHaveAttribute("readonly");
  await expect(accountCard).toContainText("Cuenta diaria E2E");
  await expect(accountCard).not.toContainText("Cuenta diaria E2E editada");
  await expect(submit).toBeFocused();
  const submitTopAfterError = await submit.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(submitTopAfterError - submitTopDuringFailure)).toBeLessThanOrEqual(5);

  await submit.click();
  await success.started;
  try {
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAttribute("aria-busy", "true");
    expect(requestCount).toBe(2);
  } finally {
    success.release();
  }

  await expect(page.locator(".account-card").filter({hasText: "Cuenta diaria E2E editada"}).first()).toBeVisible();
  await expect(page.getByText("Cuenta actualizada.", {exact: true})).toBeVisible();
  await expect(page.getByRole("dialog", {name: "Editar cuenta"})).toHaveCount(0);
  await expect(accountCard.getByRole("button", {name: "Acciones de Cuenta diaria E2E editada"})).toBeFocused();
});

test("los saldos largos del detalle caben en su columna y la privacidad oculta su longitud", async ({page}) => {
  await page.route("**/api/accounts/1/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json();
    payload.account.balance = -1_234_567.89;
    payload.account.opening_balance = -1_234_567.89;
    await route.fulfill({response, json: payload});
  });
  await openApp(page, "/?tab=accounts&account=1");
  const summary = page.locator(".account-detail .accounts-summary");
  await expect(summary.getByLabel(/Saldo actual: -1\.234\.567,89/)).toBeVisible();
  for (const width of [320, 390, 768, 1024]) {
    await page.setViewportSize({width, height: 800});
    const overflow = await summary.locator("dl > div").evaluateAll((cells) => cells.map((cell) => cell.scrollWidth - cell.clientWidth));
    expect(overflow).toHaveLength(4);
    expect(Math.max(...overflow), `Saldos solapados a ${width}px`).toBeLessThanOrEqual(1);
  }
  await toggleAmounts(page, true);
  await expect(summary.locator("[data-long-amount]")).toHaveCount(0);
  await expect(summary.getByLabel("Importe oculto")).toHaveCount(4);
});

test("el detalle recupera las comprobaciones por fecha sin recortar los importes ni mostrarlos en privado", async ({page}, testInfo) => {
  const mobile = testInfo.project.name === "webkit";
  await page.setViewportSize(mobile ? {width: 320, height: 700} : {width: 1280, height: 900});
  await openApp(page, "/?tab=accounts#bank-connections");
  await expect(page.getByRole("region", {name: "Banca conectada"})).toBeFocused();
  const card = page.getByRole("button", {name: "Abrir detalle de Cuenta diaria E2E"});
  await card.click();
  const detail = page.locator(".account-detail");
  await expect(detail.getByText("Sin sincronizaciones completadas")).toBeVisible();
  const form = detail.locator(".account-detail-reconciliation-form");
  const result = detail.locator(".account-detail-reconciliation-transition");
  for (const [date, amount] of [["2026-07-16", "4321.98"], ["2026-07-14", "1234.56"]]) {
    await form.getByLabel("Fecha del extracto").fill(date);
    await form.getByLabel("Saldo según el extracto").fill(amount);
    await form.getByRole("button", {name: "Comprobar saldo"}).click();
    await expect(result).toContainText(amount.replace(".", ","));
  }
  await page.reload();
  await expect(result).toContainText("4321,98");
  const history = page.getByRole("dialog", {name: "Otras comprobaciones"});
  const historyTrigger = detail.getByRole("button", {name: "Otras comprobaciones"});
  await historyTrigger.click();
  await expect(history).toContainText("14/07/2026");
  await expect(history).toContainText("1234,56");
  await expect(history).not.toContainText("4321,98");
  await page.keyboard.press("Escape");
  await expect(historyTrigger).toBeFocused();
  await expect(result.getByRole("navigation", {name: "Colas relacionadas con la conciliación"})).toBeVisible();
  expect(await result.evaluate((node) => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  const activity = detail.locator(".account-detail-activity");
  await expect(activity.getByRole("heading", {name: "Movimientos recientes"})).toBeVisible();
  if (mobile) {
    expect(await activity.evaluate((node: HTMLElement) => node.parentElement!.clientWidth - node.offsetWidth)).toBeLessThanOrEqual(1);
  } else {
    await expect(page.locator(".account-switcher [aria-current]")).toContainText("Cuenta diaria E2E");
    const reconciliation = await form.boundingBox();
    const recent = await activity.boundingBox();
    expect(recent!.x).toBeGreaterThan(reconciliation!.x + reconciliation!.width);
    expect(recent!.y).toBeLessThan(reconciliation!.y);
    expect(await activity.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  }
  await toggleAmounts(page, true);
  await expect(detail).not.toContainText(/4321,98|1234,56/);
  await historyTrigger.click();
  await expect(history.getByLabel("Importe oculto").first()).toBeVisible();
  await expect(history).not.toContainText(/4321,98|1234,56/);
  await history.getByRole("button", {name: "Cerrar historial de comprobaciones"}).click();
  await page.getByRole("button", {name: "Volver a cuentas"}).click();
  await expect(card).toBeFocused();
});

addAccountStep("@webkit-only", "Detalle de cuenta conserva su workbench y usa acciones estables", async (page) => {
  await page.setViewportSize({width: 1024, height: 900});
  await openApp(page, "/?tab=accounts");

  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).first().getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.locator(".account-detail-header h1")).toBeVisible();
  await expect(page.getByText("Sin verificar")).toBeVisible();
  const accountName = (await page.locator(".account-detail-header h1").textContent())?.trim();
  await expect(page.getByRole("button", {name: "Volver a cuentas"})).toHaveClass(/ui-text-button/);
  await expect(page.getByRole("button", {name: "Ver historial"})).toHaveClass(/ui-button--primary/);

  await page.getByText("Más acciones", {exact: true}).click();
  const actions = page.getByLabel("Acciones de la cuenta", {exact: true});
  await expect(actions.getByRole("button", {name: "Editar", exact: true})).toHaveClass(/ui-overflow-menu__item/);
  // Only the whole ledger can be exported. Never present it as an account export.
  await expect(actions.locator('a[href^="/exportar/"]')).toHaveCount(0);
  expect((await stableControlGeometry(page)).legacyControls).toBe(0);
  await page.getByRole("button", {name: "Editar", exact: true}).click();
  await expect(page.locator(".account-detail-header h1")).toHaveText(accountName || "");
  await expect(page.getByLabel("Nombre")).toHaveValue(accountName || "");
  await expect(page.getByLabel("Nombre")).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(actions.locator(".ui-overflow-menu__trigger")).toBeFocused();
});

test("Cuentas PC conserva detalle, borradores y foco al editar una cuenta manual", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 900});
  let changes: Record<string, unknown> = {};
  await page.route("**/api/accounts/1/", async route => {
    if (route.request().method() === "PATCH") {
      changes = route.request().postDataJSON();
      await route.fulfill({json: {ok: true, account: {id: 1, ...changes}}});
      return;
    }
    const response = await route.fetch();
    const detail = await response.json();
    detail.connection = null;
    detail.account = {...detail.account, bank_link: null, ...changes};
    await route.fulfill({response, json: detail});
  });
  await openApp(page, "/?tab=accounts&account=1");
  const url = page.url();
  const edit = page.getByRole("button", {name: "Editar", exact: true});
  const statement = page.getByLabel("Saldo según el extracto");
  await statement.fill("87");
  await expect(page.locator(".account-detail-more-actions")).toHaveCount(0);
  await edit.press("Enter");
  const name = page.getByRole("dialog").getByLabel("Nombre");
  await name.fill("Borrador de cuenta");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(url);
  await expect(edit).toBeFocused();
  await expect(statement).toHaveValue("87");
  await edit.click();
  await expect(name).toHaveValue("Borrador de cuenta");
  await page.getByRole("button", {name: "Cerrar editor de cuenta"}).click();
  await expect(edit).toBeFocused();
  await edit.click();
  await expect(name).toHaveValue("Borrador de cuenta");
  await page.getByRole("checkbox", {name: "Cuenta activa"}).uncheck();
  await page.getByRole("button", {name: "Guardar cuenta"}).click();
  await expect(page.getByText("Cuenta desactivada. La encontrarás en Cuentas inactivas.")).toBeVisible();
  await expect(page.locator(".account-detail-header h1")).toHaveText("Borrador de cuenta");
  await expect(page).toHaveURL(url);
  await expect(edit).toBeFocused();
  await expect(statement).toHaveValue("87");
});

test("Cuentas PC diferencia el historial de los movimientos del periodo", async ({page}) => {
  await page.setViewportSize({width: 1056, height: 800});
  await page.route("**/api/accounts/1/", async route => {
    const response = await route.fetch();
    const detail = await response.json();
    detail.period = {...detail.period, start: "2026-07-01", end: "2026-07-31"};
    await route.fulfill({response, json: detail});
  });
  await openApp(page, "/?tab=accounts&account=1");
  await expect(page.locator(".account-detail-balances")).toContainText("Saldo inicial");
  const flows = page.locator(".account-detail-flows");
  await expect(flows).toContainText("01/07/2026 – 31/07/2026");
  await flows.getByRole("button", {name: "Movimientos del periodo"}).click();
  await expect(page).toHaveURL(/tab=transactions/);
  const params = new URL(page.url()).searchParams;
  expect(params.get("account")).toBe("1");
  expect(params.get("date_from")).toBe("2026-07-01");
  expect(params.get("date_to")).toBe("2026-07-31");
  await page.goBack();
  await page.getByRole("button", {name: "Ver historial"}).click();
  await expect(page).toHaveURL(/tab=transactions/);
  const history = new URL(page.url()).searchParams;
  expect(history.get("account")).toBe("1");
  expect(history.has("date_from") || history.has("date_to")).toBe(false);
});

addAccountStep("@chromium-only", "los diagnósticos de conciliación abren las colas bancarias y CSV correctas", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.route("**/api/accounts/1/", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const payload = await response.json() as {latest_reconciliation: Record<string, unknown> | null};
    payload.latest_reconciliation = {
      id: 901,
      date: "2026-07-16",
      statement_balance: 1000,
      ledger_balance: 990,
      difference: 10,
      status: "difference",
      status_display: "Con diferencia",
      created_at: "2026-07-16T10:00:00+02:00",
      current_ledger_balance: 990,
      ledger_change: 0,
      stale: false,
      diagnosis: {pending_bank: 2, pending_imports: 3, possible_duplicates: 1},
    };
    await route.fulfill({response, json: payload});
  });

  const openAccountDetail = async () => {
    await openApp(page, "/?tab=accounts");
    await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
    await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  };

  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar movimientos bancarios pendientes (2)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=bank-review/);
  await expect(page.getByRole("region", {name: "Cola bancaria"})).toBeFocused();
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(0);
  await expect(page.getByText("Compra bancaria con señal E2E")).toBeVisible();

  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar importaciones pendientes (3)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=csv-review/);
  await expect(page.getByRole("region", {name: "Importaciones CSV"})).toBeFocused();
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(0);
  await expect(page.getByText("Compra CSV duplicada E2E")).toBeVisible();

  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar posibles duplicados (1)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=review-warnings/);
  await expect(page.locator("#review-workspace")).toBeFocused();
  await expect(page.getByRole("button", {name: /Con aviso 2/})).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-review-item]")).toHaveCount(2);
  await expect(page.getByText("Compra bancaria con señal E2E")).toBeVisible();
  await expect(page.getByText("Compra CSV duplicada E2E")).toBeVisible();
});

addAccountStep("@webkit-only", "el detalle conserva estructura, borrador, foco y scroll durante el refresh bancario", async (page) => {
  await page.setViewportSize({width: 390, height: 700});

  const gates = [requestGate(), requestGate()];
  let detailReads = 0;
  await openApp(page, "/?tab=accounts");
  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  await expect(page.getByText("Sin verificar")).toBeVisible();

  await page.route("**/api/accounts/1/", async (route) => {
    if (route.request().method() !== "GET") return route.continue();
    detailReads += 1;
    const gate = gates[detailReads - 1];
    gate.start();
    await gate.released;
    if (detailReads === 1) {
      const response = await route.fetch();
      const payload = await response.json() as {account: {balance: number}};
      payload.account.balance = 7777.77;
      return route.fulfill({response, json: payload});
    }
    return route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Fallo de refresco simulado."})});
  });
  await page.route("**/api/bank-connections/1/sync/async/", (route) => {
    expect(route.request().method()).toBe("POST");
    return route.fulfill({json: {ok: true}});
  });

  const draft = page.getByLabel("Saldo según el extracto");
  await draft.fill("1000");
  const trigger = page.locator(".account-detail-more-actions .ui-overflow-menu__trigger");

  for (let attempt = 0; attempt < 2; attempt += 1) {
    await trigger.click();
    await page.getByRole("button", {name: "Sincronizar", exact: true}).focus();
    await page.evaluate(() => window.scrollTo(0, 140));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    await gates[attempt].started;

    await expect(page.locator(".account-detail")).toHaveAttribute("aria-busy", "true");
    await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
    await expect(draft).toHaveValue("1000");
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    gates[attempt].release();
    if (attempt === 0) {
      await expect(page.locator(".account-detail")).toHaveAttribute("aria-busy", "false");
    } else {
      await expect(page.getByRole("alert")).toContainText(/Fallo de refresco simulado.*Se mantienen los datos anteriores/);
      await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
    }
    await expect(page.locator(".account-detail .accounts-summary").getByRole("img", {name: "Saldo actual: 7777,77 €", exact: true})).toBeVisible();
    await expect(draft).toHaveValue("1000");
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  }

});

addAccountMatrix("G12-H1 Cuentas conciliación conserva foco", motionScenarios([{label: "móvil", width: 390, height: 700}, accountFocusViewports[1]]), async ({reducedMotion}, page) => {
  const save = requestGate();
  let saveRequests = 0;
  await openApp(page, "/?tab=accounts");
  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "Conciliación", exact: true})).toBeVisible();
  await expect(page.getByText("Sin comprobaciones", {exact: true})).toBeVisible();
  await page.route("**/api/accounts/1/reconciliations/", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    expect(route.request().postDataJSON()).toEqual({date: "2026-07-16", statement_balance: "1000"});
    saveRequests += 1;
    save.start();
    await save.released;
    await route.fulfill({json: {ok: true, snapshot: {id: 93, date: "2026-07-16", statement_balance: 1000, ledger_balance: 990, difference: 10, status: "difference", status_display: "Con diferencia", created_at: "2026-07-16T10:00:00+02:00"}}});
  });
  const form = page.locator(".account-detail-reconciliation-form");
  await form.getByLabel("Fecha del extracto").fill("2026-07-16");
  await form.getByLabel("Saldo según el extracto").fill("1000");
  const submit = form.locator("button[type=submit]");
  await page.evaluate(() => window.scrollTo(0, 140));
  await submit.scrollIntoViewIfNeeded();
  await submit.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const submitTop = (await submit.boundingBox())?.y;
  const startResultMotionSamples = () => page.evaluateHandle(() => {
    const heights: number[] = [];
    const sample = () => {
      const result = document.querySelector(".account-detail-reconciliation-result");
      const panel = result?.parentElement;
      if (panel?.isConnected) heights.push(panel.getBoundingClientRect().height);
      if (heights.length < 24) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
    return heights;
  });

  try {
    await submit.press("Enter");
    await save.started;
    await expect(submit).toHaveAttribute("aria-disabled", "true");
    await expect(submit).toHaveAttribute("aria-busy", "true");
    expect(await submit.evaluate((button) => (button as HTMLButtonElement).disabled)).toBe(false);
    await expect(submit).toBeFocused();
    await expect(page.getByLabel("Saldo según el extracto")).toHaveValue("1000");
    await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);
    await form.evaluate(submitAgain);
    expect(saveRequests).toBe(1);

    const samples = await startResultMotionSamples();
    save.release();
    await expect(page.getByText("Hay una diferencia pendiente de revisar.")).toBeVisible();
    await expect(page.getByText("Extracto · 16/07/2026")).toBeVisible();
    await page.waitForFunction((heights) => heights.length === 24, samples);
    const resultHeights = await samples.jsonValue();
    expect(resultHeights).toHaveLength(24);
    const heightRange = Math.max(...resultHeights) - Math.min(...resultHeights);
    if (reducedMotion) expect(heightRange).toBeLessThan(1);
    else expect(heightRange).toBeGreaterThan(10);
    await expect(submit).toHaveAccessibleName("Comprobar saldo");
    await expect(submit).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);
  } finally {
    save.release();
  }
});

test("las tarjetas mantienen abrir detalle y agrupan el resto en un menú accesible @webkit-only", {tag: "@app-critical"}, async ({page}, testInfo) => {
  await page.route("**/api/bootstrap/", async (route) => {
    if (page.viewportSize()?.width !== 320) return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    payload.accounts[0].balance = 999999999999.99;
    payload.metrics.total_balance = 999999999999.99;
    await route.fulfill({response, json: payload});
  });

  for (const width of [320, 393, 768, 1280]) {
    await page.setViewportSize({width, height: 844});
    await openApp(page, "/?tab=accounts");
    const card = page.locator(".account-card").first();
    const detail = card.getByRole("button", {name: /^Abrir detalle de /});
    const menu = card.getByRole("button", {name: /^Acciones de /});
    await expect(detail).toBeVisible();
    await expect(menu).toBeVisible();
    expect((await detail.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    const total = await page.locator(".accounts-summary--registry dd > span").boundingBox();
    const add = await page.getByRole("button", {name: "Añadir cuenta"}).boundingBox();
    expect(total!.x + total!.width).toBeLessThanOrEqual(add!.x);

    const triggerBounds = await menu.boundingBox();
    expect(triggerBounds?.height).toBeGreaterThanOrEqual(44);
    await menu.click();
    const menuLabel = await menu.getAttribute("aria-label");
    const actions = card.getByRole("group", {name: menuLabel!});
    await expect(actions.getByRole("button", {name: "Editar", exact: true})).toBeVisible();
    await expect(actions.getByRole("button", {name: "Eliminar", exact: true})).toBeVisible();
    const actionsBounds = await actions.boundingBox();
    expect(actionsBounds!.y + actionsBounds!.height).toBeLessThanOrEqual(triggerBounds!.y + 1);
    const documentBounds = await page.evaluate(() => ({width: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth), viewport: document.documentElement.clientWidth}));
    expect(documentBounds.width).toBeLessThanOrEqual(documentBounds.viewport);
    if (width === 393) await page.screenshot({path: testInfo.outputPath("accounts-overflow-menu-mobile.png"), fullPage: false});
    if (width === 1280) await page.screenshot({path: testInfo.outputPath("accounts-overflow-menu-desktop.png"), fullPage: false});
    await page.keyboard.press("Escape");
    await expect(menu).toHaveAttribute("aria-expanded", "false");
  }

});

addAccountStep("@chromium-only", "la confirmación de eliminar cuenta devuelve el foco al menú y conserva el scroll", async (page) => {
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=accounts");

  const card = page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).first();
  const menu = card.getByRole("button", {name: "Acciones de Cuenta diaria E2E"});
  await menu.scrollIntoViewIfNeeded();
  await menu.focus();
  await menu.press("Enter");
  const deleteAction = card.getByRole("button", {name: "Eliminar", exact: true});
  await deleteAction.focus();
  const keyboardScroll = await page.evaluate(() => window.scrollY);
  await deleteAction.press("Enter");
  const dialog = page.getByRole("dialog", {name: "¿Eliminar la cuenta «Cuenta diaria E2E»?"});
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(menu).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(keyboardScroll);

  await menu.click();
  await card.getByRole("button", {name: "Eliminar", exact: true}).click();
  await expect(dialog).toBeVisible();
  const pointerScroll = await page.evaluate(() => window.scrollY);
  await dialog.getByRole("button", {name: "Cancelar"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(menu).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(pointerScroll);
});

addAccountStep("@webkit-only", "eliminar una cuenta mueve el foco a la tarjeta vecina sin sacar su lectura de vista", async (page) => {
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=accounts");

  await page.getByRole("button", {name: "Añadir cuenta"}).click();
  await page.getByLabel("Nombre").fill("Z - Temporal estabilidad E2E");
  await page.getByRole("button", {name: "Guardar cuenta"}).click();
  const temporaryCard = page.locator(".account-card").filter({hasText: "Z - Temporal estabilidad E2E"});
  await expect(temporaryCard).toBeVisible();

  const cards = page.locator(".account-card");
  const cardIndex = await cards.evaluateAll((elements, name) => elements.findIndex((element) => element.textContent?.includes(name)), "Z - Temporal estabilidad E2E");
  const cardCount = await cards.count();
  const neighbor = cards.nth(cardIndex < cardCount - 1 ? cardIndex + 1 : cardIndex - 1);
  const neighborAction = neighbor.getByRole("button", {name: "Abrir detalle"});
  await temporaryCard.scrollIntoViewIfNeeded();
  const neighborBoxBefore = await neighborAction.boundingBox();
  const scrollBeforeDelete = await page.evaluate(() => window.scrollY);
  const menu = temporaryCard.getByRole("button", {name: "Acciones de Z - Temporal estabilidad E2E"});
  await menu.click();
  await temporaryCard.getByRole("button", {name: "Eliminar", exact: true}).click();
  await page.getByRole("dialog", {name: "¿Eliminar la cuenta «Z - Temporal estabilidad E2E»?"}).getByRole("button", {name: "Eliminar cuenta"}).click();

  await expect(temporaryCard).toHaveCount(0);
  await expect(neighborAction).toBeFocused();
  const neighborBoxAfter = await neighborAction.boundingBox();
  const scrollAfterDelete = await page.evaluate(() => window.scrollY);
  expect(neighborBoxBefore).not.toBeNull();
  expect(neighborBoxAfter).not.toBeNull();
  expect(neighborBoxAfter!.y + scrollAfterDelete).toBeCloseTo(neighborBoxBefore!.y + scrollBeforeDelete, 0);
  expect(neighborBoxAfter!.y).toBeGreaterThanOrEqual(0);
  expect(neighborBoxAfter!.y + neighborBoxAfter!.height).toBeLessThanOrEqual(700);
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@chromium-only" : "@webkit-only";
  addAccountStep(browserTag, `eliminar la última cuenta conserva la lectura del estado vacío en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: "reduce"});
    let accountId = 0;
    let accountName = "";
    let deleted = false;
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as Record<string, unknown>;
      const sourceAccounts = payload.accounts as Array<Record<string, unknown>>;
      const account = sourceAccounts.find((candidate) => candidate.name === "Cuenta diaria E2E") || sourceAccounts[0];
      if (!account) throw new Error("La fixture de Cuentas necesita al menos una cuenta.");
      accountId = Number(account.id);
      accountName = String(account.name);
      const accounts = deleted ? [] : [account];
      payload.accounts = accounts;
      if (payload.dashboard && typeof payload.dashboard === "object") {
        payload.dashboard = {...payload.dashboard as Record<string, unknown>, account_balances: accounts};
      }
      await route.fulfill({response, json: payload});
    });
    await page.route("**/api/accounts/**", async (route) => {
      if (route.request().method() !== "DELETE" || new URL(route.request().url()).pathname !== `/api/accounts/${accountId}/`) return route.continue();
      deleted = true;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Cuenta eliminada."})});
    });

    await openApp(page, "/?tab=accounts");
    const main = page.locator("#main-content");
    const card = main.locator(".account-card").filter({hasText: accountName});
    await expect(card).toHaveCount(1);
    await card.scrollIntoViewIfNeeded();
    await page.evaluate(() => window.scrollTo(0, Math.min(100, document.documentElement.scrollHeight - innerHeight)));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const emptyMessage = main.getByText("Aún no hay cuentas activas.", {exact: true});
    const menu = card.getByRole("button", {name: `Acciones de ${accountName}`});
    await menu.click();
    await card.getByRole("button", {name: "Eliminar", exact: true}).click();
    await page.getByRole("dialog", {name: `¿Eliminar la cuenta «${accountName}»?`}).getByRole("button", {name: "Eliminar cuenta"}).click();

    await expect(card).toHaveCount(0);
    await expect(emptyMessage).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    const addAccount = main.getByRole("button", {name: "Añadir cuenta"});
    const focusedElement = await page.evaluate(() => {
      const element = document.activeElement as HTMLElement | null;
      return element ? {tag: element.tagName, id: element.id, role: element.getAttribute("role"), label: element.getAttribute("aria-label"), text: element.textContent?.trim().slice(0, 48)} : null;
    });
    await expect(addAccount, `Active element after removing the last account: ${JSON.stringify(focusedElement)}`).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await expect(page.getByText("Cuenta eliminada.", {exact: true})).toBeVisible();
    await expect(addAccount).toHaveText("Añadir cuenta");
    await addAccount.press("Enter");
    await expect(page.getByLabel("Nombre", {exact: true})).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(addAccount).toBeFocused();
    await expect(addAccount).toBeInViewport();
  });
}

test("Inicio conduce al saldo sin confirmar de la cuenta que vence sin forzar otra consulta", async ({page}) => {
  await page.setViewportSize({width: 360, height: 800});
  const requests: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().includes("/api/bank-connections/")) requests.push(request.url());
  });
  await page.route("**/api/bootstrap/", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const today = data.monthly_report.date_to;
    const bank = data.connections.find((item: {id: number}) => item.id === 1);
    const now = new Date().toISOString();
    Object.assign(bank, {last_attempt_at: now, last_synced_at: now, sync_status: "idle", status: "authorized", last_error: ""});
    const account = bank.accounts.find((item: {id: number}) => item.id === 1);
    Object.assign(account.bank_link, {last_transaction_date: today, remote_balance: null});
    data.dashboard.recurring_next = {account_id: account.id, account: account.name, date: today, amount: 25,
      name: "Mensualidad", category: "Hogar", status: "Pendiente", url: "/?tab=planning"};
    await route.fulfill({response, json: data});
  });
  await openApp(page, "/");
  const notice = page.getByRole("link", {name: /Cuenta diaria E2E · Saldo sin confirmar · Vencimiento/});
  await expect(notice).toBeVisible();
  expect(await notice.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  page.on("request", request => {
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) requests.push(request.url());
  });
  await notice.click();
  await expect(page).toHaveURL(url => url.searchParams.get("tab") === "accounts" && url.searchParams.get("account") === "1");
  const panel = page.locator(".account-detail-bank");
  await expect(panel.getByText("Último intento de sincronización")).toBeVisible();
  await expect(panel.getByText("Última consulta de movimientos")).toBeVisible();
  await expect(panel.getByText("Último apunte recibido")).toBeVisible();
  await expect(panel.getByText("Sin verificar")).toBeVisible();
  expect(await panel.evaluate(element => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  expect(requests).toEqual([]);
});
