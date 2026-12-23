import type {Page} from "playwright/test";
import {expect, focusMotionPairwiseStates, installPageErrorGuard, openApp, appStep, test, toggleAmounts} from "./helpers";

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
    addAccountStep(browserTag, stepTitle, (page) => run(scenario, page));
  }
}

function submitAgain(element: Element) {
  if (!(element instanceof HTMLFormElement)) throw new Error("Se esperaba un formulario");
  element.requestSubmit(element.querySelector<HTMLButtonElement>("button[type=submit]"));
}

async function stableControlGeometry(page: import("playwright/test").Page) {
  return page.locator("#main-content").evaluate((main) => {
    const visible = (element: Element) => {
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
    };
    const controls = [...main.querySelectorAll<HTMLElement>(".ui-button, .ui-icon-button, .ui-text-button, .ui-input, .ui-select")].filter(visible);
    return {
      heights: controls.map((control) => control.getBoundingClientRect().height),
      legacyControls: main.querySelectorAll(".button, .icon-button, .text-button").length,
      documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      viewportWidth: document.documentElement.clientWidth,
    };
  });
}

test("Cuentas consume controles estables en móvil y desktop @chromium-only", {tag: "@app-critical"}, async ({page}, testInfo) => {
  const assertNoPageErrors = installPageErrorGuard(page);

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

  assertNoPageErrors();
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

test("una cuenta inactiva se puede recuperar sin mezclar su saldo con el total", async ({page}, testInfo) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  assertNoPageErrors();
});

addAccountMatrix("Añadir cuenta traslada el foco al formulario", accountPairwiseScenarios, async ({viewport, input, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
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
  assertNoPageErrors();
});

addAccountMatrix("Sincronización bancaria conserva foco y ancla", accountMotionScenarios, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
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
  let releaseFailure!: () => void;
  let reachFailure!: () => void;
  let releaseSuccess!: () => void;
  let reachSuccess!: () => void;
  const failureReached = new Promise<void>((resolve) => {reachFailure = resolve;});
  const failureReleased = new Promise<void>((resolve) => {releaseFailure = resolve;});
  const successReached = new Promise<void>((resolve) => {reachSuccess = resolve;});
  const successReleased = new Promise<void>((resolve) => {releaseSuccess = resolve;});
  await page.route("**/api/bank-connections/444/sync/async/", async (route) => {
    requestCount += 1;
    if (requestCount === 1) {
      reachFailure();
      await failureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo sincronizar el banco."})});
      return;
    }
    reachSuccess();
    await successReleased;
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
  await failureReached;
  await expect(sync).toBeFocused();
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(sync).toHaveAttribute("aria-disabled", "true");
  expect(await sync.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await sync.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(1);
  releaseFailure();

  const alert = row.getByRole("alert");
  await expect(alert).toContainText("No se pudo sincronizar el banco.");
  await expect(sync).toBeFocused();
  await expect(sync).not.toHaveAttribute("aria-busy", "true");
  const errorTop = await sync.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(errorTop - initialTop)).toBeLessThan(1.5);

  await sync.press("Enter");
  await successReached;
  expect(requestCount).toBe(2);
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(alert).toHaveCount(0);
  releaseSuccess();

  await expect(page.getByRole("status").filter({hasText: "Sincronización solicitada."})).toBeVisible();
  await expect(row.getByRole("status")).toHaveText("Sincronizando…");
  await expect(sync).toHaveAttribute("aria-busy", "true");
  await expect(sync).toBeFocused();
  await sync.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(2);
  assertNoPageErrors();
});

addAccountMatrix("Desconectar banco conserva el diálogo y permite reintentar", accountPairwiseScenarios, async ({viewport, input, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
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
  let releaseFailure!: () => void;
  let reachFailure!: () => void;
  let releaseSuccess!: () => void;
  let reachSuccess!: () => void;
  const failureReached = new Promise<void>((resolve) => {reachFailure = resolve;});
  const failureReleased = new Promise<void>((resolve) => {releaseFailure = resolve;});
  const successReached = new Promise<void>((resolve) => {reachSuccess = resolve;});
  const successReleased = new Promise<void>((resolve) => {releaseSuccess = resolve;});
  await page.route("**/api/bank-connections/444/disconnect/", async (route) => {
    requestCount += 1;
    if (requestCount === 1) {
      reachFailure();
      await failureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo confirmar la revocación remota. El estado local no ha cambiado; puedes volver a intentarlo."})});
      return;
    }
    reachSuccess();
    await successReleased;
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
  await failureReached;
  await expect(confirm).toHaveAttribute("aria-busy", "true");
  await expect(confirm).toHaveAttribute("aria-disabled", "true");
  expect(await confirm.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await confirm.evaluate((element) => element.dispatchEvent(new MouseEvent("click", {bubbles: true})));
  expect(requestCount).toBe(1);
  releaseFailure();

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
  await successReached;
  expect(requestCount).toBe(2);
  await expect(confirm).toHaveAttribute("aria-busy", "true");
  await expect(alert).toHaveCount(0);
  releaseSuccess();

  await expect(dialog).not.toBeVisible();
  await expect(row).toHaveCount(0);
  await expect(page.locator("#main-content:focus, #main-content :focus")).toBeVisible();
  await expect(page.locator("#bank-connections").getByRole("status")).toHaveText("Conexión bancaria desconectada.");
  const finalMetrics = await page.evaluate(() => ({scrollY: window.scrollY, panelTop: document.getElementById("bank-connections")?.getBoundingClientRect().top}));
  expect(finalMetrics.scrollY, JSON.stringify({scrollBefore, panelTopBefore, finalMetrics})).toBe(scrollBefore);
  expect(finalMetrics.panelTop).toBeCloseTo(panelTopBefore, 1);
  assertNoPageErrors();
});

addAccountMatrix("Autorización bancaria conserva foco y permite reintentar", accountPairwiseScenarios, async ({viewport, input, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as {review: {has_banking_configured: boolean}};
    payload.review.has_banking_configured = true;
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  let directoryRequests = 0;
  let authorizationRequests = 0;
  let releaseDirectoryFailure!: () => void;
  let reachDirectoryFailure!: () => void;
  let releaseDirectorySuccess!: () => void;
  let reachDirectorySuccess!: () => void;
  let releaseAuthorizationFailure!: () => void;
  let reachAuthorizationFailure!: () => void;
  let releaseAuthorizationSuccess!: () => void;
  let reachAuthorizationSuccess!: () => void;
  const directoryFailureReached = new Promise<void>((resolve) => {reachDirectoryFailure = resolve;});
  const directoryFailureReleased = new Promise<void>((resolve) => {releaseDirectoryFailure = resolve;});
  const directorySuccessReached = new Promise<void>((resolve) => {reachDirectorySuccess = resolve;});
  const directorySuccessReleased = new Promise<void>((resolve) => {releaseDirectorySuccess = resolve;});
  const authorizationFailureReached = new Promise<void>((resolve) => {reachAuthorizationFailure = resolve;});
  const authorizationFailureReleased = new Promise<void>((resolve) => {releaseAuthorizationFailure = resolve;});
  const authorizationSuccessReached = new Promise<void>((resolve) => {reachAuthorizationSuccess = resolve;});
  const authorizationSuccessReleased = new Promise<void>((resolve) => {releaseAuthorizationSuccess = resolve;});
  await page.route("**/api/bank-connect/**", async (route) => {
    if (route.request().method() === "GET") {
      directoryRequests += 1;
      if (directoryRequests === 1) {
        reachDirectoryFailure();
        await directoryFailureReleased;
        await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo cargar el directorio bancario."})});
        return;
      }
      reachDirectorySuccess();
      await directorySuccessReleased;
      const country = directoryRequests === 2 ? "ES" : "FR";
      const banks = [{name: "Banco Estable E2E", country}];
      if (country === "FR") {
        for (let i = 1; i <= 12; i++) banks.push({name: `Banque ${i}`, country});
      }
      await route.fulfill({json: {ok: true, configured: true, countries: ["ES", "FR"], country, banks}});
      return;
    }
    authorizationRequests += 1;
    const input = route.request().postDataJSON() as {return_to: string};
    expect(input).toMatchObject({bank_country: "FR", bank_name: "Banco Estable E2E"});
    expect(input.return_to).toBe(`${new URL(page.url()).origin}/?tab=accounts`);
    if (authorizationRequests === 1) {
      reachAuthorizationFailure();
      await authorizationFailureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo autorizar con el banco."})});
      return;
    }
    reachAuthorizationSuccess();
    await authorizationSuccessReleased;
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
  await directoryFailureReached;
  await expect(closeBank).toBeFocused();
  await expect(panel.locator('[aria-busy="true"]')).toBeVisible();
  const directoryScroll = await page.evaluate(() => window.scrollY);
  releaseDirectoryFailure();

  await expect(panel.getByRole("alert")).toContainText("No se pudo cargar el directorio bancario.");
  const retryDirectory = panel.getByRole("button", {name: /Reintentar carga de bancos|Cargando bancos/});
  await expect(retryDirectory).toBeVisible();
  await expect(closeBank).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(directoryScroll);
  if (input === "teclado") {
    await retryDirectory.focus();
    await retryDirectory.press("Enter");
  } else await retryDirectory.click();
  await directorySuccessReached;
  await expect(retryDirectory).toHaveAttribute("aria-busy", "true");
  await expect(retryDirectory).toHaveAttribute("aria-disabled", "true");
  expect(await retryDirectory.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  await expect(retryDirectory).toBeFocused();
  releaseDirectorySuccess();
  const bankSelect = panel.getByRole("combobox", {name: "Banco", exact: true});
  await expect(bankSelect).toHaveValue("Banco Estable E2E");
  await expect(bankSelect).toBeFocused();
  const country = panel.getByRole("combobox", {name: "País del banco"});
  await expect(country).toHaveValue("ES");
  const changed = page.waitForRequest(req => req.url().endsWith("/api/bank-connect/?country=FR"));
  await country.selectOption("FR");
  await changed;
  await expect(country).toHaveValue("FR");
  await panel.getByRole("searchbox", {name: "Buscar banco"}).fill("estable");
  await expect(bankSelect).toHaveValue("Banco Estable E2E");

  const submit = panel.getByRole("button", {name: /Autorizar con mi banco|Redirigiendo/});
  await submit.focus();
  const submitTop = (await submit.boundingBox())?.y;
  const submitScroll = await page.evaluate(() => window.scrollY);
  if (input === "teclado") await submit.press("Enter");
  else await submit.click();
  await authorizationFailureReached;
  await expect(submit).toHaveAttribute("aria-busy", "true");
  await expect(submit).toHaveAttribute("aria-disabled", "true");
  expect(await submit.evaluate((element: HTMLButtonElement) => element.disabled)).toBe(false);
  const form = submit.locator("xpath=ancestor::form");
  await form.evaluate(submitAgain);
  expect(authorizationRequests).toBe(1);
  await expect(submit).toBeFocused();
  releaseAuthorizationFailure();

  await expect(form.getByRole("alert")).toContainText("No se pudo autorizar con el banco.");
  await expect(bankSelect).toHaveValue("Banco Estable E2E");
  await expect(submit).toBeFocused();
  await expect(submit).not.toHaveAttribute("aria-busy", "true");
  expect(await page.evaluate(() => window.scrollY)).toBe(submitScroll);
  expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);

  if (input === "teclado") await submit.press("Enter");
  else await submit.click();
  await authorizationSuccessReached;
  expect(authorizationRequests).toBe(2);
  await expect(submit).toHaveAttribute("aria-busy", "true");
  releaseAuthorizationSuccess();
  await page.waitForURL("https://bank.example.test/authorize?state=e2e");
  await expect(page).toHaveTitle("Bank authorization");
  assertNoPageErrors();
});

addAccountMatrix("Alta de cuenta conserva foco y borrador", accountMotionScenarios, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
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
  let releaseFailure!: () => void;
  let reachFailure!: () => void;
  let releaseSuccess!: () => void;
  let reachSuccess!: () => void;
  const failureReached = new Promise<void>((resolve) => {reachFailure = resolve;});
  const failureReleased = new Promise<void>((resolve) => {releaseFailure = resolve;});
  const successReached = new Promise<void>((resolve) => {reachSuccess = resolve;});
  const successReleased = new Promise<void>((resolve) => {releaseSuccess = resolve;});
  await page.route("**/api/accounts/", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    requestCount += 1;
    if (requestCount === 1) {
      reachFailure();
      await failureReleased;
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
    reachSuccess();
    await successReleased;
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
  await failureReached;
  let submitTopDuringFailure = 0;
  try {
    await expect(submit).toBeFocused();
    await expect(submit).not.toHaveAttribute("disabled");
    await expect(submit).toHaveAttribute("aria-disabled", "true");
    await expect(submit).toHaveAttribute("aria-busy", "true");
    await expect(nameInput).toHaveAttribute("readonly", "");
    submitTopDuringFailure = await submit.evaluate((element) => element.getBoundingClientRect().top);
    const pendingBox = await submit.boundingBox();
    if (!pendingBox) throw new Error("El botón Guardar cuenta no está visible durante el envío.");
    await page.mouse.click(pendingBox.x + pendingBox.width / 2, pendingBox.y + pendingBox.height / 2);
    expect(requestCount).toBe(1);
  } finally {
    releaseFailure();
  }

  await expect(page.getByRole("alert")).toContainText("No se pudo crear la cuenta.");
  await expect(nameInput).toHaveValue("Cuenta temporal de estabilidad");
  await expect(nameInput).not.toHaveAttribute("readonly");
  await expect(page.locator(".account-card")).toHaveCount(accountCountBefore);
  await expect(submit).toBeFocused();
  await expect(submit).not.toHaveAttribute("aria-disabled");
  const submitTopAfterError = await submit.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(submitTopAfterError - submitTopDuringFailure)).toBeLessThanOrEqual(5);

  await submit.press("Enter");
  await successReached;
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
    releaseSuccess();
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
  assertNoPageErrors();
});

addAccountMatrix("Edición de cuenta conserva foco y borrador", accountMotionScenarios, async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let accountTemplate: Record<string, unknown> | null = null;
  let updatedAccount: Record<string, unknown> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as {accounts: Array<Record<string, unknown>>};
    accountTemplate ||= payload.accounts.find((account) => account.name === "Cuenta diaria E2E") || payload.accounts[0] || null;
    if (updatedAccount) payload.accounts = payload.accounts.map((account) => account.id === updatedAccount?.id ? updatedAccount : account);
    await route.fulfill({response, body: JSON.stringify(payload)});
  });

  let requestCount = 0;
  let releaseFailure!: () => void;
  let reachFailure!: () => void;
  let releaseSuccess!: () => void;
  let reachSuccess!: () => void;
  const failureReached = new Promise<void>((resolve) => {reachFailure = resolve;});
  const failureReleased = new Promise<void>((resolve) => {releaseFailure = resolve;});
  const successReached = new Promise<void>((resolve) => {reachSuccess = resolve;});
  const successReleased = new Promise<void>((resolve) => {releaseSuccess = resolve;});
  await page.route("**/api/accounts/**", async (route) => {
    if (route.request().method() !== "PATCH") return route.continue();
    requestCount += 1;
    if (requestCount === 1) {
      reachFailure();
      await failureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo actualizar la cuenta."})});
      return;
    }
    const input = route.request().postDataJSON() as Record<string, unknown>;
    if (!accountTemplate) throw new Error("Falta la plantilla de cuenta de la fixture.");
    updatedAccount = {...accountTemplate, ...input};
    reachSuccess();
    await successReleased;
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
  await failureReached;
  let submitTopDuringFailure = 0;
  try {
    await expect(submit).toBeFocused();
    await expect(submit).not.toHaveAttribute("disabled");
    await expect(submit).toHaveAttribute("aria-disabled", "true");
    await expect(submit).toHaveAttribute("aria-busy", "true");
    await expect(nameInput).toHaveAttribute("readonly", "");
    submitTopDuringFailure = await submit.evaluate((element) => element.getBoundingClientRect().top);
    const pendingBox = await submit.boundingBox();
    if (!pendingBox) throw new Error("El botón Guardar cuenta no está visible durante la edición.");
    await page.mouse.click(pendingBox.x + pendingBox.width / 2, pendingBox.y + pendingBox.height / 2);
    expect(requestCount).toBe(1);
  } finally {
    releaseFailure();
  }

  await expect(page.getByRole("alert")).toContainText("No se pudo actualizar la cuenta.");
  await expect(nameInput).toHaveValue("Cuenta diaria E2E editada");
  await expect(nameInput).not.toHaveAttribute("readonly");
  await expect(accountCard).toContainText("Cuenta diaria E2E");
  await expect(accountCard).not.toContainText("Cuenta diaria E2E editada");
  await expect(submit).toBeFocused();
  const submitTopAfterError = await submit.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(submitTopAfterError - submitTopDuringFailure)).toBeLessThanOrEqual(5);

  await submit.click();
  await successReached;
  try {
    await expect(submit).toBeFocused();
    await expect(submit).toHaveAttribute("aria-busy", "true");
    expect(requestCount).toBe(2);
  } finally {
    releaseSuccess();
  }

  await expect(page.locator(".account-card").filter({hasText: "Cuenta diaria E2E editada"}).first()).toBeVisible();
  await expect(page.getByText("Cuenta actualizada.", {exact: true})).toBeVisible();
  await expect(page.getByRole("dialog", {name: "Editar cuenta"})).toHaveCount(0);
  await expect(accountCard.getByRole("button", {name: "Acciones de Cuenta diaria E2E editada"})).toBeFocused();
  assertNoPageErrors();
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
    const overlaps = await summary.locator("dl > div").evaluateAll((cells) => cells.some((cell) => cell.scrollWidth > cell.clientWidth + 1));
    expect(overlaps, `Saldos solapados a ${width}px`).toBe(false);
  }
  await toggleAmounts(page, true);
  await expect(summary.locator("[data-long-amount]")).toHaveCount(0);
  await expect(summary.getByLabel("Importe oculto")).toHaveCount(4);
});

test("el detalle recupera las comprobaciones por fecha sin recortar los importes ni mostrarlos en privado", async ({page}, testInfo) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  expect(await activity.evaluate((node) => node.parentElement!.clientWidth - node.offsetWidth)).toBeLessThanOrEqual(1);
  await toggleAmounts(page, true);
  await expect(detail).not.toContainText(/4321,98|1234,56/);
  await historyTrigger.click();
  await expect(history.getByLabel("Importe oculto").first()).toBeVisible();
  await expect(history).not.toContainText(/4321,98|1234,56/);
  await history.getByRole("button", {name: "Cerrar historial de comprobaciones"}).click();
  await page.getByRole("button", {name: "Volver a cuentas"}).click();
  await expect(card).toBeFocused();
  assertNoPageErrors();
});

addAccountStep("@webkit-only", "Detalle de cuenta conserva su workbench y usa acciones estables", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 1024, height: 900});
  await openApp(page, "/?tab=accounts");

  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).first().getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.locator(".account-detail-header h1")).toBeVisible();
  await expect(page.getByText("No disponible con procedencia verificable.")).toBeVisible();
  const accountName = (await page.locator(".account-detail-header h1").textContent())?.trim();
  await expect(page.getByRole("button", {name: "Volver a cuentas"})).toHaveClass(/ui-text-button/);
  await expect(page.getByRole("button", {name: "Ver movimientos"})).toHaveClass(/ui-button--primary/);

  await page.getByText("Más acciones", {exact: true}).click();
  const actions = page.getByLabel("Acciones de la cuenta", {exact: true});
  await expect(actions.getByRole("button", {name: "Editar", exact: true})).toHaveClass(/ui-overflow-menu__item/);
  // Only the whole ledger can be exported. Never present it as an account export.
  await expect(actions.locator('a[href^="/exportar/"]')).toHaveCount(0);
  expect((await stableControlGeometry(page)).legacyControls).toBe(0);
  await page.getByRole("button", {name: "Editar", exact: true}).click();
  await expect(page.getByRole("region", {name: "Resumen de cuentas"})).toBeVisible();
  await expect(page.getByLabel("Nombre")).toHaveValue(accountName || "");
  await expect(page.getByLabel("Nombre")).toBeFocused();
  assertNoPageErrors();
});

addAccountStep("@chromium-only", "los diagnósticos de conciliación abren las colas bancarias y CSV correctas", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
    await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
    await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  };
  const returnToAccount = async () => {
    await openApp(page, "/?tab=accounts");
  };

  await openApp(page, "/?tab=accounts");
  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar movimientos bancarios pendientes (2)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=bank-review/);
  await expect(page.getByRole("region", {name: "Cola bancaria"})).toBeFocused();
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(0);
  await expect(page.getByText("Compra bancaria con señal E2E")).toBeVisible();

  await returnToAccount();
  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar importaciones pendientes (3)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=csv-review/);
  await expect(page.getByRole("region", {name: "Importaciones CSV"})).toBeFocused();
  await expect(page.locator('[data-review-item^="bank:"]')).toHaveCount(0);
  await expect(page.getByText("Compra CSV duplicada E2E")).toBeVisible();

  await returnToAccount();
  await openAccountDetail();
  await page.getByRole("button", {name: "Revisar posibles duplicados (1)"}).click();
  await expect(page).toHaveURL(/tab=review/);
  await expect(page).toHaveURL(/focus=review-warnings/);
  await expect(page.locator("#review-workspace")).toBeFocused();
  await expect(page.getByRole("button", {name: /Con aviso 2/})).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("[data-review-item]")).toHaveCount(2);
  await expect(page.getByText("Compra bancaria con señal E2E")).toBeVisible();
  await expect(page.getByText("Compra CSV duplicada E2E")).toBeVisible();
  assertNoPageErrors();
});

addAccountStep("@webkit-only", "el detalle conserva estructura, borrador, foco y scroll durante el refresh bancario", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 700});

  const gates = [0, 1].map(() => {
    let release!: () => void;
    let start!: () => void;
    const released = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { start = resolve; });
    return {release, start, released, started};
  });
  let detailReads = 0;
  await openApp(page, "/?tab=accounts");
  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  await expect(page.getByText("No disponible con procedencia verificable.")).toBeVisible();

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
  await page.route("**/api/bank-connections/1/sync/async/", (route) => route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true})}));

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
      await expect(page.locator(".account-detail .accounts-summary").getByRole("img", {name: "Saldo actual: 7777,77 €", exact: true})).toBeVisible();
    } else {
      await expect(page.getByRole("alert")).toContainText(/Fallo de refresco simulado.*Se mantienen los datos anteriores/);
      await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
    }
    await expect(draft).toHaveValue("1000");
    await expect(trigger).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  }

  assertNoPageErrors();
});

addAccountMatrix("G12-H1 Cuentas conciliación conserva foco", motionScenarios([{label: "móvil", width: 390, height: 700}, accountFocusViewports[1]]), async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  let releaseSave!: () => void;
  let markSaveStarted!: () => void;
  const saveGate = new Promise<void>((resolve) => {releaseSave = resolve;});
  const saveStarted = new Promise<void>((resolve) => {markSaveStarted = resolve;});
  let saveRequests = 0;
  await openApp(page, "/?tab=accounts");
  await page.locator(".account-card").filter({hasText: "Cuenta diaria E2E"}).getByRole("button", {name: "Abrir detalle"}).click();
  await expect(page.getByRole("heading", {name: "Cuenta diaria E2E"})).toBeVisible();
  await expect(page.getByRole("heading", {name: "Conciliación", exact: true})).toBeVisible();
  await expect(page.getByText("Sin comprobaciones", {exact: true})).toBeVisible();
  await page.route("**/api/accounts/1/reconciliations/", async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    saveRequests += 1;
    markSaveStarted();
    await saveGate;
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
  const startResultMotionSamples = () => page.evaluate(() => {
    const auditWindow = window as typeof window & {__accountResultHeights?: Array<{height: number; connected: boolean}>};
    auditWindow.__accountResultHeights = [];
    const begin = (element: HTMLElement) => {
      let frame = 0;
      const sample = () => {
        auditWindow.__accountResultHeights!.push({height: element.getBoundingClientRect().height, connected: element.isConnected});
        frame += 1;
        if (frame < 24) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    };
    const result = document.querySelector<HTMLElement>(".account-detail-reconciliation-result");
    if (result?.parentElement) begin(result.parentElement);
    else {
      const observer = new MutationObserver(() => {
        const mounted = document.querySelector<HTMLElement>(".account-detail-reconciliation-result");
        if (!mounted?.parentElement) return;
        observer.disconnect();
        begin(mounted.parentElement);
      });
      observer.observe(document.body, {childList: true, subtree: true});
    }
  });

  try {
    await submit.press("Enter");
    await saveStarted;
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

    await startResultMotionSamples();
    releaseSave();
    await expect(page.getByText("Hay una diferencia pendiente de revisar.")).toBeVisible();
    await expect(page.getByText("Extracto · 16/07/2026")).toBeVisible();
    await page.waitForFunction(() => (window as typeof window & {__accountResultHeights?: unknown[]}).__accountResultHeights?.length === 24);
    const heights = await page.evaluate(() => (window as typeof window & {__accountResultHeights?: Array<{height: number; connected: boolean}>}).__accountResultHeights || []);
    const resultHeights = heights.filter((sample) => sample.connected).map((sample) => sample.height);
    const heightRange = resultHeights.length ? Math.max(...resultHeights) - Math.min(...resultHeights) : 0;
    if (reducedMotion) expect(heightRange).toBeLessThan(1);
    else expect(heightRange).toBeGreaterThan(10);
    await expect(submit).toHaveAccessibleName("Comprobar saldo");
    await expect(submit).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await submit.boundingBox())?.y).toBeCloseTo(submitTop!, 0);
    assertNoPageErrors();
  } finally {
    releaseSave();
  }
});

test("las tarjetas mantienen abrir detalle y agrupan el resto en un menú accesible @webkit-only", {tag: "@app-critical"}, async ({page}, testInfo) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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

  assertNoPageErrors();
});

addAccountStep("@chromium-only", "la confirmación de eliminar cuenta devuelve el foco al menú y conserva el scroll", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  assertNoPageErrors();
});

addAccountStep("@webkit-only", "eliminar una cuenta mueve el foco a la tarjeta vecina sin sacar su lectura de vista", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  assertNoPageErrors();
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@chromium-only" : "@webkit-only";
  addAccountStep(browserTag, `eliminar la última cuenta conserva la lectura del estado vacío en ${viewport.label}`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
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
    assertNoPageErrors();
  });
}
