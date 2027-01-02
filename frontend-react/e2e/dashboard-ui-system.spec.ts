import type {Locator, Page, TestInfo} from "playwright/test";
import type {BootstrapPayload} from "../src/shared/model/bootstrap";
import type {DashboardOverview} from "../src/shared/model/dashboard";
import {controlGeometry, expectDailyBalanceControl, mockSnapshotRead, registerAppStepGroup, septemberSnapshot, type AppStep} from "./dashboard-helpers";
import {expectDialogDismissal} from "./dialog-helpers";
import {e2eApiOrigin, expect, focusMotionPairwiseStates, notifyOnline, openApp, resetE2eDatabase, runAppSteps, test, toggleAmounts} from "./helpers";

function assignedBrowser(viewport: {width: number}, reducedMotion: boolean) {
  return (viewport.width <= 480) !== reducedMotion ? "@chromium-only" : "@webkit-only";
}

const dashboardViewports = [
  {label: "móvil", width: 390, height: 844},
  {label: "desktop", width: 1280, height: 900},
] as const;
const dashboardMotionScenarios = dashboardViewports.flatMap((viewport) =>
  [false, true].map((reducedMotion) => ({viewport, reducedMotion})),
);

test("Resumen carga una sola serie al entrar, la recorre por teclado y abre el movimiento correcto", {tag: "@app-critical"}, async ({page}) => {
  const endpoint = "/api/dashboard/overview/";
  const requests: string[] = [];
  page.on("request", (request) => {if (request.url().endsWith(endpoint)) requests.push(request.url());});
  await page.setViewportSize({width: 375, height: 844});
  const enterDashboard = async () => {
    const initial = page.waitForResponse("**/api/bootstrap/");
    await openApp(page, "/?tab=transactions");
    await expect(page.locator("[data-ledger-item-id]").first()).toBeVisible();
    expect(requests).toHaveLength(0);
    const loaded = page.waitForResponse((response) => response.url().endsWith(endpoint));
    await page.locator(".bottom-nav").getByRole("button", {name: "Resumen", exact: true}).click();
    const bootstrap: BootstrapPayload = await (await initial).json();
    const overview: DashboardOverview = await (await loaded).json();
    expect(requests).toHaveLength(1);
    return {bootstrap, overview};
  };
  // Repeat only if midnight in Madrid fell between the two server reads.
  const madrid = new Intl.DateTimeFormat("es-ES", {timeZone: "Europe/Madrid"});
  const before = madrid.format();
  let {bootstrap, overview} = await enterDashboard();
  if (madrid.format() !== before) {
    requests.length = 0;
    ({bootstrap, overview} = await enterDashboard());
  }
  expect(overview.total_balance).toBe(bootstrap.metrics.total_balance);
  const asOf = bootstrap.metrics.projection!.as_of;
  expect(overview.daily_balances[0]?.date).toBe(bootstrap.metrics.start);
  expect(overview.daily_balances.map(({date}) => date)).toEqual(
    Array.from({length: Number(asOf.slice(-2))}, (_, day) => `${asOf.slice(0, 8)}${String(day + 1).padStart(2, "0")}`),
  );
  await expectDailyBalanceControl(page, overview.daily_balances);
  await expect(page.locator(".dashboard-columns .dashboard-movement")).toHaveCount(4);
  expect(requests).toHaveLength(1);
  const latest = bootstrap.recent[0];
  await page.locator(".dashboard-movement").first().click();
  await expect(page).toHaveURL(/tab=transactions/);
  expect(new URL(page.url()).searchParams.get("exact_description")).toBe(latest.description);
  await expect(page.locator(`[data-ledger-item-id="${latest.id}"]`)).toBeVisible();
  expect(requests).toHaveLength(1);
});

test("Resumen mantiene la densidad guardada al cambiar de sección y al recargar", async ({page}) => {
  await page.setViewportSize({width: 375, height: 844});
  await openApp(page);
  const shell = page.locator(".dashboard-shell");
  await shell.getByRole("button", {name: "Personalizar"}).click();
  const saved = page.waitForResponse((response) =>
    response.url().endsWith("/api/dashboard/preferences/") && response.request().method() === "PUT",
  );
  await page.getByRole("button", {name: "Compacta"}).click();
  expect((await saved).ok()).toBe(true);
  await page.getByRole("button", {name: "Listo"}).click();
  await expect(shell).toHaveClass(/is-compact/);
  const nav = page.locator(".bottom-nav");
  await nav.getByRole("button", {name: "Movimientos", exact: true}).click();
  await expect(shell).toHaveCount(0);
  await nav.getByRole("button", {name: "Resumen", exact: true}).click();
  await expect(shell).toHaveClass(/is-compact/);
  await page.reload();
  await expect(shell).toHaveClass(/is-compact/);
});

test("La privacidad retira los importes y la evolución también de la vista de información", {tag: "@app-critical"}, async ({page}) => {
  await page.setViewportSize({width: 375, height: 844});
  await openApp(page);
  await openDashboardMore(page);
  await toggleAmounts(page, true);
  const dashboard = page.locator(".dashboard-shell");
  await expect(dashboard.getByRole("region", {name: "Avisos y detalles"})).toBeVisible();
  await expect(dashboard.locator(".dashboard-curve, .ui-money-amount number-flow-react")).toHaveCount(0);
  await expect(dashboard.locator(".ui-money-amount:not([aria-label='Importe oculto'])")).toHaveCount(0);
  await expect(dashboard).not.toContainText(/\d+,\d\d\s*€/);
  await dashboard.getByRole("button", {name: "Volver al resumen"}).click();
  await expect(dashboard.getByText("Saldo y evolución ocultos")).toBeVisible();
});

test("Atrás vuelve al botón de Plan del mes sin imponerlo al elegir Resumen", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  await openApp(page);
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  const plan = page.getByRole("button", {name: /^Plan de /});
  await plan.press("Enter");
  await expect(page.locator(".planning-sections")).toBeVisible();
  await page.setViewportSize({width: 390, height: 844});
  const counts = signal();
  await page.route("**/api/dashboard/overview/", async route => {
    await counts.promise;
    await route.continue();
  });
  await page.goBack();
  const fullyVisible = () => plan.evaluate(button => {
    const bounds = button.getBoundingClientRect();
    return bounds.top >= document.querySelector(".app-header")!.getBoundingClientRect().bottom
      && bounds.bottom <= document.querySelector(".bottom-nav")!.getBoundingClientRect().top;
  });
  try {
    await expect(plan).toBeFocused();
    await expect.poll(fullyVisible).toBe(true);
  } finally {
    counts.resolve();
  }
  await expect(plan).toContainText("metas de ahorro activas");
  await expect.poll(fullyVisible).toBe(true);
  await expect(plan).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator(".planning-sections")).toBeVisible();
  await page.locator(".bottom-nav").getByRole("button", {name: "Resumen", exact: true}).press("Enter");
  await expect(plan).toBeVisible();
  await expect(plan).not.toBeFocused();
});

test("Resumen lleva del aviso de patrones al apartado de suscripciones de Plan", async ({page}) => {
  await page.setViewportSize({width: 320, height: 720});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    bootstrap.dashboard.pending_subscription_count = 4;
    bootstrap.dashboard.subscriptions = [{description: "Servicio reservado", median_amount: 49, months_seen: 5, typical_day: 2}];
    await route.fulfill({response, json: bootstrap});
  });
  await openApp(page);
  await openDashboardMore(page);
  const notice = page.getByRole("link", {name: "Revisar suscripciones en Plan"});
  await expect(notice).toHaveAttribute("href", "/?tab=planning#planning-candidates-heading");
  await expect(page.getByText("4 patrones pendientes de confirmar")).toBeVisible();
  await expect(page.locator(".dashboard-shell")).not.toContainText("Servicio reservado");
  await notice.click();
  await expect(page.locator("#planning-candidates-heading")).toBeFocused();
  await expect(page.locator("#planning-candidates-heading")).toBeInViewport();
  await expect(page).toHaveURL(/\?tab=planning#planning-candidates-heading$/);
});

test("Los avisos de Resumen abren el gasto pendiente de categorizar y las colas correctas", {tag: "@app-critical"}, async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page);
  const csrf = (await page.context().cookies()).find(({name}) => name === "csrftoken")?.value;
  expect(csrf).toBeTruthy();
  const bootstrap = await page.request.get("/api/bootstrap/").then((response) => response.json());
  const account = bootstrap.accounts.find(({active}: {active: boolean}) => active);
  const category = bootstrap.categories.find(({display_name}: {display_name: string}) => display_name === "Comida E2E");
  expect(account?.id).toBeTruthy();
  expect(category?.id).toBeTruthy();
  for (const [description, categoryId] of [["Gasto E2E sin categoría", ""], ["Gasto E2E ya categorizado", String(category.id)]]) {
    const response = await page.request.post("/api/transactions/", {
      headers: {"X-CSRFToken": csrf!},
      data: {kind: "expense", account: String(account.id), amount: "13.79", date: "2026-07-18", description, category: categoryId},
    });
    expect(response.status()).toBe(201);
  }
  const expiredRule = await page.request.post("/api/recurring-rules/", {
    headers: {"X-CSRFToken": csrf!},
    data: {name: "Regla vencida E2E", kind: "expense", account: String(account.id), amount: "5.80", category: String(category.id), frequency: "monthly", day_of_month: 8, start_date: "2025-01-08", end_date: "2025-02-08", active: true},
  });
  expect(expiredRule.status()).toBe(201);
  await openApp(page);
  await openDashboardMore(page);
  await page.getByRole("link", {name: "Ver gastos sin categoría"}).click();
  await expect(page.getByRole("button", {name: "Quitar filtro Categoría: Sin categoría"})).toBeVisible();
  await expect(page).toHaveURL(/kind=expense/);
  await expect(page).toHaveURL(/category_family=uncategorized/);
  const results = page.locator("[data-ledger-item-id]");
  await expect(results.filter({hasText: "Gasto E2E sin categoría"})).toContainText("13,79");
  await expect(results.filter({hasText: "Gasto E2E ya categorizado"})).toHaveCount(0);
  await page.getByRole("button", {name: /^Filtros,/}).click();
  await page.getByRole("combobox", {name: "Categoría", exact: true}).selectOption(String(category.id));
  await page.getByRole("button", {name: "Aplicar filtros"}).click();
  await expect(results.filter({hasText: "Gasto E2E ya categorizado"})).toContainText("13,79");
  await expect(results.filter({hasText: "Gasto E2E sin categoría"})).toHaveCount(0);
  await expect(page).toHaveURL(/kind=expense/);

  await openApp(page);
  await openDashboardMore(page);
  const bankLink = page.getByRole("link", {name: "Revisar cola bancaria"});
  await expect(bankLink).toHaveAccessibleDescription(/Movimientos bancarios pendientes/);
  const action = bankLink.getByText("Movimientos bancarios pendientes");
  await expect(action).toBeVisible();
  await page.setViewportSize({width: 1280, height: 900});
  await expect(action).toBeVisible();
  await expect(bankLink).toHaveAccessibleName("Revisar cola bancaria");
  await page.setViewportSize({width: 390, height: 844});
  await action.click();
  await expect(page.getByRole("region", {name: "Cola bancaria"})).toBeFocused();
  await expect(page.getByText("Compra bancaria confirmable E2E")).toBeVisible();

  await openApp(page);
  await openDashboardMore(page);
  await page.getByRole("link", {name: "Revisar duplicados"}).click();
  await expect(page.getByRole("region", {name: "Importaciones CSV"})).toBeFocused();
  await expect(page.getByText("Compra CSV duplicada E2E")).toBeVisible();

  await openApp(page);
  await openDashboardMore(page);
  await page.getByRole("link", {name: "Ver reglas vencidas"}).click();
  const expired = page.getByRole("region", {name: /^Caducados/});
  await expect(expired.getByRole("heading")).toBeFocused();
  await expect(expired.getByText("Regla vencida E2E")).toBeVisible();
});

const dashboardStepsByBrowser: Record<"@chromium-only" | "@webkit-only", AppStep[]> = {
  "@chromium-only": [],
  "@webkit-only": [],
};

function addDashboardStep(browserTag: "@chromium-only" | "@webkit-only", title: string, run: (page: Page, testInfo: TestInfo) => Promise<void>) {
  dashboardStepsByBrowser[browserTag].push({title, run});
}

function addDashboardMotion(title: string, run: (scenario: typeof dashboardMotionScenarios[number], page: Page) => Promise<void>) {
  for (const scenario of dashboardMotionScenarios) {
    const {viewport, reducedMotion} = scenario;
    const browserTag = assignedBrowser(viewport, reducedMotion);
    addDashboardStep(
      browserTag,
      `${title} en ${viewport.label} (movimiento ${reducedMotion ? "reducido" : "normal"})`,
      (page) => run(scenario, page),
    );
  }
}

function registerDashboardStepGroup(title: string, browserTag: "@chromium-only" | "@webkit-only") {
  registerAppStepGroup(`${title} ${browserTag}`, dashboardStepsByBrowser[browserTag]);
}

function dashboardGeometry(page: Page) {
  return controlGeometry(page, ".ui-button, .ui-icon-button, .ui-text-button, .ui-segmented__item",
    ".button, .icon-button, .text-button, .action-link, .primary-action");
}

async function expectFocusTargetVisible(element: Locator) {
  expect(await element.evaluate((target) => {
    const rect = target.getBoundingClientRect();
    return rect.top >= 0 && rect.bottom <= window.innerHeight;
  })).toBe(true);
}

async function openDashboardMore(page: Page) {
  const trigger = page.getByRole("button", {name: "Avisos y detalles"});
  await trigger.click();
  await expect(page.getByRole("region", {name: "Avisos y detalles"})).toBeVisible();
}

for (const width of [320, 375, 390, 1024, 1280]) {
  test(`Resumen consume controles estables a ${width}px ${width <= 480 ? "@chromium-only" : "@webkit-only"}`, {tag: "@app-critical"}, async ({page}, testInfo) => {
    await page.setViewportSize({width, height: 900});
    await openApp(page, "/");
    const main = page.locator("#main-content");
    const cover = main.locator(".dashboard-cover");
    await expect(cover.getByRole("heading", {name: "Saldo total"})).toBeVisible();
    await expect(main.locator(".dashboard-shell h1")).toHaveCount(0);
    await expect(cover.getByText("Cargando evolución…")).toHaveCount(0);
    await expect(cover.getByText("Reintentar")).toHaveCount(0);
    await expect(main.locator('[aria-busy="true"]')).toHaveCount(0);
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    });

    const customize = main.getByRole("button", {name: "Personalizar"});
    await expect(customize).toHaveClass(/\bui-button\b/);
    await expect(customize).toHaveAttribute("aria-haspopup", "dialog");
    const balance = (await cover.boundingBox())!;
    const review = (await main.locator(".dashboard-review").boundingBox())!;
    if (width <= 480) {
      expect(review.x).toBeCloseTo(balance.x);
      expect(review.y).toBeGreaterThan(balance.y + balance.height);
    } else {
      const results = (await main.locator(".dashboard-results").boundingBox())!;
      const recent = (await main.locator(".dashboard-recent").boundingBox())!;
      expect(results.y).toBeCloseTo(balance.y);
      expect(results.x).toBeGreaterThan(balance.x + balance.width);
      expect(review.x).toBeCloseTo(results.x);
      expect(review.y).toBeGreaterThan(results.y + results.height);
      expect(recent.x).toBeCloseTo(balance.x);
      expect(recent.width).toBeCloseTo(results.x + results.width - balance.x, 0);
      await expect(main.locator(".dashboard-movement-meta").first()).toBeVisible();
    }
    await expect(page.getByRole("button", {name: "Añadir movimiento", exact: true})).toBeVisible();
    await expect(main.locator(".dashboard-add-trigger")).toHaveCount(0);

    const geometry = await dashboardGeometry(page);
    expect(geometry.legacyControls).toBe(0);
    expect(geometry.heights.length).toBeGreaterThan(0);
    expect(Math.min(...geometry.heights)).toBeGreaterThanOrEqual(39.5);
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);

    await page.screenshot({path: testInfo.outputPath(`dashboard-${width}.png`), fullPage: true});
    await customize.click();
    const mode = page.getByRole("group", {name: "Densidad del resumen"});
    await expect(mode.getByRole("button", {name: "Normal"})).toHaveClass(/ui-segmented__item/);
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(customize).toBeFocused();

  });
}


function signal() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {resolve = done;});
  return {promise, resolve};
}

addDashboardStep("@chromium-only", "el dashboard conserva el resumen y el foco mientras se actualiza el bootstrap", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/");

  const {promise: allowRefresh, resolve: releaseBootstrap} = signal();
  const {promise: refreshStarted, resolve: markRefreshStarted} = signal();
  let originalBalance = 0;
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json() as {metrics: {total_balance: number}};
    originalBalance = bootstrap.metrics.total_balance;
    bootstrap.metrics.total_balance += 1;
    markRefreshStarted();
    await allowRefresh;
    await route.fulfill({response, body: JSON.stringify(bootstrap)});
  });

  const main = page.locator("#main-content");
  const reading = page.getByRole("region", {name: "Estado del mes"});
  await expect(reading.getByText("Cargando evolución…")).toHaveCount(0);
  const readingBefore = await reading.innerText();
  // The animation renders all ten digits in each column. Its accessible name carries the displayed amount.
  const total = reading.locator(".dashboard-balance").getByRole("img");
  const balanceLabel = (value: number) => "Saldo total: " + value.toLocaleString("es-ES", {style: "currency", currency: "EUR"});
  await expect(total).toBeVisible();
  const accounts = reading.getByRole("button", {name: "Cuentas", exact: true});
  await accounts.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);

  try {
    await notifyOnline(page);
    await refreshStarted;
    await expect(main.getByRole("status").filter({hasText: "Actualizando"})).toHaveCount(0);
    expect(await reading.innerText()).toBe(readingBefore);
    await expect(total).toHaveAccessibleName(balanceLabel(originalBalance));
    await expect(accounts).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    releaseBootstrap();
    await expect(total).toHaveAccessibleName(balanceLabel(originalBalance + 1));
    await expect(total.locator("number-flow-react")).toBeVisible();
    await expect(accounts).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  } finally {
    releaseBootstrap();
  }
});

addDashboardStep("@webkit-only", "Inicio conserva el resumen tras un fallo temporal y retira los datos si se deniega el acceso", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/");
  const reading = page.getByRole("region", {name: "Estado del mes"});
  await expect(reading).toBeVisible();
  await page.waitForLoadState("networkidle");
  const readingBefore = await reading.innerText();
  const accounts = reading.getByRole("button", {name: "Cuentas", exact: true});
  await accounts.focus();
  const scrollBefore = await page.evaluate(() => window.scrollY);

  const refresh = async (status: number, error: string) => {
    await page.route("**/api/bootstrap/", (route) => route.fulfill({
      status,
      contentType: "application/json",
      body: JSON.stringify({error}),
    }), {times: 1});
    const response = page.waitForResponse((result) => result.url().includes("/api/bootstrap/") && result.status() === status);
    await notifyOnline(page);
    await (await response).finished();
  };

  await refresh(429, "Vuelve a intentarlo en unos segundos.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(await reading.innerText()).toBe(readingBefore);
  await expect(accounts).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  await refresh(403, "Acceso denegado.");
  await expect(page.getByRole("alert").filter({hasText: "Acceso denegado."})).toBeVisible();
  await expect(reading).toHaveCount(0);
  expect(await page.evaluate(() => localStorage.getItem("miscuentas.api./api/bootstrap/"))).toBeNull();
  await page.getByRole("button", {name: "Reintentar", exact: true}).click();
  await expect(reading).toBeVisible();
  await expect(page.getByText("Acceso denegado.", {exact: true})).toHaveCount(0);
});

for (const reducedMotion of [false, true] as const) {
  const browserTag = reducedMotion ? "@chromium-only" : "@webkit-only";
  addDashboardStep(browserTag, `volver a la aplicación actualiza en segundo plano y mantiene la geometría móvil${reducedMotion ? " con movimiento reducido" : ""}`, async (page, testInfo) => {
    resetE2eDatabase(testInfo);
    const apiOrigin = e2eApiOrigin(testInfo);
    await page.setViewportSize({width: 390, height: 844});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await openApp(page, "/");

    const {promise: refreshGate, resolve: releaseRefresh} = signal();
    const {promise: refreshStarted, resolve: markRefreshStarted} = signal();
    await page.route("**/api/bootstrap/", async (route) => {
      // This test covers refresh geometry; proxy behavior has separate coverage.
      const response = await page.request.get(`${apiOrigin}/api/bootstrap/`);
      markRefreshStarted();
      await refreshGate;
      await route.fulfill({status: response.status(), contentType: "application/json", json: await response.json()});
    });

    const main = page.locator("#main-content");
    const heading = main.locator(".dashboard-cover");
    const header = page.locator(".app-header");
    const layout = () => main.evaluate((element) => {
      const cover = element.querySelector(".dashboard-cover")!.getBoundingClientRect();
      return {y: cover.y, height: element.getBoundingClientRect().height, scroll: window.scrollY};
    });
    await main.evaluate((element) => (element as HTMLElement).focus({preventScroll: true}));
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
    await expect(heading.getByText("Cargando evolución…")).toHaveCount(0);
    await page.evaluate(() => document.fonts.ready);
    const before = await layout();
    const headerBox = (await header.boundingBox())!;
    const gap = before.y - headerBox.y - headerBox.height;
    expect(gap).toBeGreaterThanOrEqual(12);
    expect(gap).toBeLessThanOrEqual(30);
    const response = page.waitForResponse("**/api/bootstrap/");
    try {
      // A visible tab revalidates after a 30-second cooldown.
      await page.clock.setFixedTime(new Date(Date.now() + 31_000));
      await page.evaluate(() => document.dispatchEvent(new Event("visibilitychange")));
      await refreshStarted;
      await expect(main).toBeFocused();
      await expect(main.locator('[aria-busy="true"]')).toHaveCount(0);
      expect(await layout()).toEqual(before);
    } finally {
      releaseRefresh();
    }
    await (await response).finished();
    await expect(main).toBeFocused();
    expect(await layout()).toEqual(before);
  });
}


addDashboardStep("@webkit-only", "reemplazar el snapshot devuelve el foco al disparador por teclado y puntero", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json() as {metrics: {start: string}; preferences: {last_snapshot_month: string}};
    bootstrap.preferences.last_snapshot_month = bootstrap.metrics.start.slice(0, 7);
    await route.fulfill({response, body: JSON.stringify(bootstrap)});
  });
  await openApp(page, "/");
  await openDashboardMore(page);

  const saveSnapshot = page.getByRole("button", {name: "Guardar cierre"});
  const dialog = page.getByRole("dialog", {name: "¿Reemplazar el cierre mensual?"});
  await expectDialogDismissal(page, saveSnapshot, dialog);
});

async function setLastSnapshotMonth(page: Page, month: string) {
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap: BootstrapPayload = await response.json();
    bootstrap.preferences.last_snapshot_month = month;
    await route.fulfill({response, json: bootstrap});
  });
}

async function trackPreviewMotion(page: Page, reducedMotion: boolean) {
  await expect(page.locator(".snapshot-preview")).toHaveCount(0);
  const probe = await page.evaluateHandle(() => ({
    heights: new Promise<number[]>((resolve) => {
      const heights: number[] = [];
      let frames = 0;
      const sample = () => {
        const preview = document.querySelector(".snapshot-preview");
        if (preview) heights.push(preview.getBoundingClientRect().height);
        if (frames++ < 30) requestAnimationFrame(sample);
        else resolve(heights);
      };
      requestAnimationFrame(sample);
    }),
  }));
  return async () => {
    const heights = await probe.evaluate(({heights}) => heights);
    expect(heights.length).toBeGreaterThan(20);
    const range = Math.max(...heights) - Math.min(...heights);
    if (reducedMotion) expect(range).toBeLessThan(1);
    else expect(range).toBeGreaterThan(2);
  };
}

addDashboardMotion("Guardar snapshot conserva foco, lectura y reintento", async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await setLastSnapshotMonth(page, "");

  const methods: string[] = [];
  const {promise: firstPostReached, resolve: reachedFirstPost} = signal();
  const {promise: firstPostReleased, resolve: releaseFirstPost} = signal();
  const {promise: successReached, resolve: reachedSuccess} = signal();
  const {promise: successReleased, resolve: releaseSuccess} = signal();
  await page.route("**/api/dashboard/snapshot/", async (route) => {
    methods.push(route.request().method());
    if (methods.length === 1) {
      reachedFirstPost();
      await firstPostReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo guardar el cierre."})});
      return;
    }
    reachedSuccess();
    await successReleased;
    await route.fulfill({json: {ok: true, replaced: false, snapshot: septemberSnapshot}});
  });

  await openApp(page, "/");
  await openDashboardMore(page);
  const saveSnapshot = page.locator(".snapshot-widget .ui-button");
  await saveSnapshot.scrollIntoViewIfNeeded();
  await saveSnapshot.focus();
  const buttonTopBefore = await saveSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  await saveSnapshot.press("Enter");
  await firstPostReached;
  await expect(saveSnapshot).toBeFocused();
  await expect(saveSnapshot).not.toHaveAttribute("disabled");
  await expect(saveSnapshot).toHaveAttribute("aria-disabled", "true");
  await expect(saveSnapshot).toHaveAttribute("aria-busy", "true");
  const pendingButtonBox = await saveSnapshot.boundingBox();
  if (!pendingButtonBox) throw new Error("El botón de guardado desapareció durante la petición.");
  await page.mouse.click(pendingButtonBox.x + pendingButtonBox.width / 2, pendingButtonBox.y + pendingButtonBox.height / 2);
  expect(methods).toEqual(["POST"]);
  releaseFirstPost();

  await expect(page.getByRole("alert")).toContainText("No se pudo guardar el cierre.");
  await expect(saveSnapshot).toBeFocused();
  await expect(saveSnapshot).not.toHaveAttribute("aria-disabled");
  const buttonTopAfterError = await saveSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(buttonTopAfterError - buttonTopBefore)).toBeLessThan(1);

  await saveSnapshot.press("Enter");
  await successReached;
  await expect(saveSnapshot).toBeFocused();
  await expect(saveSnapshot).toHaveAttribute("aria-busy", "true");
  expect(methods).toEqual(["POST", "POST"]);
  const checkPreviewMotion = await trackPreviewMotion(page, reducedMotion);
  releaseSuccess();

  const preview = page.locator(".snapshot-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Saldo");
  await expect(saveSnapshot).toBeFocused();
  await expect(saveSnapshot).toHaveAccessibleName("Guardar cierre");
  expect(methods).toEqual(["POST", "POST"]);
  await expect(preview).toContainText("Cierre guardado.");
  await checkPreviewMotion();
  const closeSnapshot = preview.getByRole("button", {name: "Cerrar vista previa"});
  await closeSnapshot.focus();
  await closeSnapshot.press("Enter");
  await expect(preview).toHaveCount(0);
  await expect(saveSnapshot).toBeFocused();
  await expect(page.getByRole("button", {name: "Ver cierre"})).toBeVisible();
  await expectFocusTargetVisible(saveSnapshot);
});

for (const viewport of dashboardViewports) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `cerrar snapshot restaura el foco visible en ${viewport.label} con teclado y puntero`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await setLastSnapshotMonth(page, septemberSnapshot.month);
    await mockSnapshotRead(page);

    await openApp(page, "/");
    await openDashboardMore(page);
    const viewSnapshot = page.getByRole("button", {name: "Ver cierre"});
    const closeSnapshot = page.getByRole("button", {name: "Cerrar vista previa"});
    await viewSnapshot.scrollIntoViewIfNeeded();
    await viewSnapshot.focus();
    await viewSnapshot.press("Enter");
    await expect(closeSnapshot).toBeVisible();
    await closeSnapshot.focus();
    await closeSnapshot.press("Enter");
    await expect(page.locator(".snapshot-preview")).toHaveCount(0);
    await expect(viewSnapshot).toBeFocused();
    await expectFocusTargetVisible(viewSnapshot);

    await viewSnapshot.click();
    await expect(closeSnapshot).toBeVisible();
    await closeSnapshot.focus();
    await closeSnapshot.click();
    await expect(page.locator(".snapshot-preview")).toHaveCount(0);
    await expect(viewSnapshot).toBeFocused();
    await expectFocusTargetVisible(viewSnapshot);
    await expect(page.locator(".snapshot-widget").getByText("Guardado · septiembre de 2026")).toBeVisible();
  });
}


addDashboardMotion("Ver cierre conserva foco y lectura", async ({viewport, reducedMotion}, page) => {
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await setLastSnapshotMonth(page, septemberSnapshot.month);

  let requestCount = 0;
  const {promise: failureReached, resolve: reachFailure} = signal();
  const {promise: failureReleased, resolve: releaseFailure} = signal();
  const {promise: successReached, resolve: reachSuccess} = signal();
  const {promise: successReleased, resolve: releaseSuccess} = signal();
  await page.route("**/api/dashboard/snapshot/**", async (route) => {
    requestCount += 1;
    if (requestCount === 1) {
      reachFailure();
      await failureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo cargar el cierre."})});
      return;
    }
    reachSuccess();
    await successReleased;
    await route.fulfill({json: {snapshot: septemberSnapshot}});
  });

  await openApp(page, "/");
  await openDashboardMore(page);
  const viewSnapshot = page.getByRole("button", {name: "Ver cierre"});
  await viewSnapshot.scrollIntoViewIfNeeded();
  await viewSnapshot.focus();
  const buttonTopBefore = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  await viewSnapshot.press("Enter");
  await failureReached;
  await expect(viewSnapshot).toBeFocused();
  await expect(viewSnapshot).not.toHaveAttribute("disabled");
  await expect(viewSnapshot).toHaveAttribute("aria-disabled", "true");
  await expect(viewSnapshot).toHaveAttribute("aria-busy", "true");
  const pendingBox = await viewSnapshot.boundingBox();
  if (!pendingBox) throw new Error("El botón Ver cierre desapareció durante la petición.");
  await page.mouse.click(pendingBox.x + pendingBox.width / 2, pendingBox.y + pendingBox.height / 2);
  expect(requestCount).toBe(1);
  releaseFailure();

  await expect(page.getByRole("alert")).toContainText("No se pudo cargar el cierre.");
  await expect(viewSnapshot).toBeFocused();
  await expect(viewSnapshot).not.toHaveAttribute("aria-disabled");
  await expect(page.locator(".snapshot-preview")).toHaveCount(0);
  const buttonTopAfterError = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(buttonTopAfterError - buttonTopBefore)).toBeLessThan(1);

  await viewSnapshot.press("Enter");
  await successReached;
  await expect(viewSnapshot).toBeFocused();
  await expect(viewSnapshot).toHaveAttribute("aria-busy", "true");
  expect(requestCount).toBe(2);
  const checkPreviewMotion = await trackPreviewMotion(page, reducedMotion);
  releaseSuccess();

  const preview = page.locator(".snapshot-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Saldo");
  await expect(viewSnapshot).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const buttonTopAfterSuccess = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(buttonTopAfterSuccess - buttonTopBefore)).toBeLessThan(1);
  await checkPreviewMotion();
  await expect(page.locator(".snapshot-widget").getByText("Guardado · septiembre de 2026")).toBeVisible();
});

for (const viewport of dashboardViewports) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Ver cierre conserva el preview anterior si falla la recarga en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await setLastSnapshotMonth(page, septemberSnapshot.month);
    let requestCount = 0;
    const {promise: refreshReached, resolve: reachRefresh} = signal();
    const {promise: refreshReleased, resolve: releaseRefresh} = signal();
    await page.route("**/api/dashboard/snapshot/**", async (route) => {
      requestCount += 1;
      if (requestCount === 1) {
        await route.fulfill({json: {snapshot: septemberSnapshot}});
        return;
      }
      reachRefresh();
      await refreshReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo cargar el cierre."})});
    });

    await openApp(page, "/");
    await openDashboardMore(page);
    const viewSnapshot = page.getByRole("button", {name: "Ver cierre"});
    await viewSnapshot.scrollIntoViewIfNeeded();
    await viewSnapshot.focus();
    await viewSnapshot.press("Enter");
    const preview = page.locator(".snapshot-preview");
    await expect(preview).toContainText("Saldo");
    const previousPreview = await preview.evaluate((element) => element.textContent);
    const buttonTopBefore = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);

    await viewSnapshot.press("Enter");
    await refreshReached;
    await expect(viewSnapshot).toBeFocused();
    await expect(viewSnapshot).toHaveAttribute("aria-busy", "true");
    expect(await preview.evaluate((element) => element.textContent)).toBe(previousPreview);
    expect(requestCount).toBe(2);
    releaseRefresh();
    await expect(page.getByRole("alert")).toContainText("No se pudo cargar el cierre.");
    await expect(viewSnapshot).toBeFocused();
    expect(await preview.evaluate((element) => element.textContent)).toBe(previousPreview);
    await expect(page.locator(".snapshot-widget").getByText("Guardado · septiembre de 2026")).toBeVisible();
    const buttonTopAfterError = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);
    expect(Math.abs(buttonTopAfterError - buttonTopBefore)).toBeLessThan(1);
  });
}


test("Resumen separa cierres y resultado mensual sin mover los importes al cargar la curva", async ({page}) => {
  await page.setViewportSize({width: 1024, height: 768});
  const series = signal();
  await page.route("**/api/dashboard/overview/", async (route) => {
    const response = await route.fetch();
    const overview: DashboardOverview = await response.json();
    const first = overview.daily_balances[0];
    overview.daily_balances = [first, {...first, date: first.date.slice(0, 8) + "02", balance: overview.total_balance}];
    await series.promise;
    await route.fulfill({response, json: overview});
  });
  await openApp(page, "/");
  const result = page.getByRole("heading", {name: /^Resultado de /});
  const hint = page.getByText(/Saldo al cierre de cada día · Arrastra/);
  await expect(page.getByText("Cargando evolución…")).toBeVisible();
  await expect(result).toBeVisible();
  await expect(hint).toBeHidden();
  await page.evaluate(() => document.fonts.ready);
  const top = (await result.boundingBox())!.y;
  series.resolve();
  await expect(hint).toBeVisible();
  expect((await result.boundingBox())!.y).toBeCloseTo(top);
  await page.setViewportSize({width: 390, height: 844});
  await expect(hint).toBeHidden();
  await expect(result).toBeHidden();
  await expect(page.getByRole("slider", {name: "Saldo al cierre de cada día"})).toBeVisible();
});

test("Resumen alinea las acciones con el contenido aunque aumente la altura de la ventana", async ({page}) => {
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/");
  const shell = page.locator(".dashboard-shell");
  const more = shell.getByRole("button", {name: "Avisos y detalles"});
  const customize = shell.getByRole("button", {name: "Personalizar"});
  await expect(more).toBeVisible();
  await page.evaluate(() => document.fonts.ready);
  for (const height of [768, 1080]) {
    await page.setViewportSize({width: 1366, height});
    const body = (await shell.locator(".dashboard-columns").locator("..").boundingBox())!;
    const first = (await more.boundingBox())!;
    const last = (await customize.boundingBox())!;
    expect(first.y - body.y - body.height).toBeGreaterThan(0);
    expect(first.y - body.y - body.height).toBeLessThan(32);
    expect(first.x).toBeCloseTo(body.x);
    expect(first.y).toBeCloseTo(last.y);
    expect(last.x + last.width).toBeCloseTo(body.x + body.width);
  }
});

test("Dashboard conserva el foco al abrir y cerrar desde la campana de avisos", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/");
  const bell = page.locator("#dashboard-alert-summary");
  const back = page.getByRole("button", {name: "Volver al resumen"});
  const alertLabel = await bell.getAttribute("aria-label");
  await expect(bell).toHaveText(/^(?:!|[1-9]\d?|99\+)$/);
  await bell.press("Enter");
  await expect(back).toBeFocused();
  await expect(back).toHaveAccessibleDescription(alertLabel!);
  await back.press("Enter");
  await expect(bell).toBeFocused();
  await expectFocusTargetVisible(bell);
});

// DX-48 keeps all four pairwise rows in each engine; the open debt covers triples only.
test("Resumen recupera el foco y la posición inicial al cerrar Avisos y detalles", async ({browser}, testInfo) => {
  const steps = focusMotionPairwiseStates(dashboardViewports).map(({viewport, input, reducedMotion}) => ({
    title: `Resumen recupera el foco de Avisos y detalles con ${input} en ${viewport.label} (movimiento ${reducedMotion ? "reducido" : "normal"})`,
    run: async (page: Page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
      await openApp(page, "/");
      const trigger = page.getByRole("button", {name: "Avisos y detalles"});
      await trigger.scrollIntoViewIfNeeded();
      await trigger.focus();
      const triggerTopBefore = await trigger.evaluate((element) => element.getBoundingClientRect().top);
      const main = page.getByRole("region", {name: "Estado del mes"});
      const region = page.getByRole("region", {name: "Avisos y detalles"});
      const back = page.getByRole("button", {name: "Volver al resumen"});
      if (input === "teclado") await trigger.press("Enter");
      else await trigger.click();
      await expect(region).toBeVisible();
      if (viewport.width >= 1024) {
        await expect(main).toBeVisible();
        await expect(back).toHaveAttribute("aria-expanded", "true");
      } else {
        await expect(main).toBeHidden();
      }
      await expect(back).toBeFocused();
      await expectFocusTargetVisible(back);
      if (viewport.width < 1024) expect(await page.evaluate(() => window.scrollY)).toBe(0);
      else await expect(region).toBeInViewport();
      if (input === "teclado") await back.press("Enter");
      else await back.click();
      await expect(trigger).toBeFocused();
      await expect(region).toBeHidden();
      await expect(main).toBeVisible();
      await expectFocusTargetVisible(trigger);
      const top = await trigger.evaluate((element) => element.getBoundingClientRect().top);
      expect(Math.abs(top - triggerTopBefore)).toBeLessThan(2);
    },
  }));
  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page));
});

for (const viewport of dashboardViewports) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Dashboard mantiene el estado adicional al cerrar y reabrir en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await setLastSnapshotMonth(page, septemberSnapshot.month);
    await mockSnapshotRead(page);

    await openApp(page, "/");
    await openDashboardMore(page);
    const viewSnapshot = page.getByRole("button", {name: "Ver cierre"});
    await viewSnapshot.click();
    const preview = page.locator(".snapshot-preview");
    await expect(preview).toBeVisible();
    const savedPreview = await preview.evaluate((element) => element.textContent);
    const trigger = page.getByRole("button", {name: "Volver al resumen"});
    await trigger.click();
    await expect(page.getByRole("region", {name: "Estado del mes"})).toBeVisible();
    await expect(preview).toBeHidden();

    await openDashboardMore(page);
    await expect(preview).toBeVisible();
    expect(await preview.evaluate((element) => element.textContent)).toBe(savedPreview);
    await expect(trigger).toBeFocused();
  });
}


addDashboardStep("@webkit-only", "cambiar la densidad y reordenar módulos conserva foco y scroll con movimiento reducido", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/");

  const main = page.locator("#main-content");
  await openDashboardMore(page);
  const customize = main.getByRole("button", {name: "Personalizar"});
  await customize.click();
  const density = page.getByRole("group", {name: "Densidad del resumen"});
  const normal = density.getByRole("button", {name: "Normal"});
  const compact = density.getByRole("button", {name: "Compacta"});
  await normal.press("Enter");
  await expect(main.locator(".dashboard-shell")).not.toHaveClass(/is-compact/);
  await compact.focus();
  const scrollBeforeMode = await page.evaluate(() => window.scrollY);
  await compact.press("Enter");
  await expect(compact).toBeFocused();
  await expect(main.locator(".dashboard-shell")).toHaveClass(/is-compact/);
  await expect(main.getByRole("heading", {name: "Saldo por cuenta"})).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeMode);
  await normal.press("Enter");
  await expect(normal).toBeFocused();
  await expect(main.locator(".dashboard-shell")).not.toHaveClass(/is-compact/);
  const dialog = page.getByRole("dialog", {name: "Personalizar resumen"});
  const activityTitlesBefore = await main.locator(".dashboard-more-content :is(.activity-accounts-widget, .dashboard-recent) h2").allTextContents();
  const moveCandidates = [
    "Subir Saldo por cuenta", "Bajar Saldo por cuenta",
    "Subir Últimos movimientos", "Bajar Últimos movimientos",
  ];
  let moveControl = null as Awaited<ReturnType<typeof dialog.getByRole>> | null;
  for (const name of moveCandidates) {
    const candidate = dialog.getByRole("button", {name});
    if (await candidate.isEnabled()) {
      moveControl = candidate;
      break;
    }
  }
  if (!moveControl) throw new Error("El resumen no ofrece un cambio de orden disponible para los módulos de actividad.");
  await moveControl.focus();
  const scrollBeforeMove = await page.evaluate(() => window.scrollY);
  const dialogScrollBeforeMove = await dialog.evaluate((element) => element.scrollTop);
  await moveControl.press("Enter");
  await expect.poll(() => moveControl!.evaluate((element) => element.closest(".editor-row")?.contains(document.activeElement))).toBe(true);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeMove);
  expect(await dialog.evaluate((element) => element.scrollTop)).toBe(dialogScrollBeforeMove);
  await dialog.getByRole("button", {name: "Listo"}).click();
  await expect(dialog).toBeHidden();
  await expect(customize).toBeFocused();

  const activityTitles = await main.locator(".dashboard-more-content :is(.activity-accounts-widget, .dashboard-recent) h2").allTextContents();
  expect(activityTitlesBefore).toHaveLength(2);
  expect(activityTitles).toEqual([...activityTitlesBefore].reverse());
});

addDashboardStep("@chromium-only", "anima el cambio de tamaño de las regiones cuando el usuario permite movimiento", async (page) => {
  await page.setViewportSize({width: 1280, height: 900});
  await page.emulateMedia({reducedMotion: "no-preference"});
  await openApp(page, "/");
  await page.getByRole("button", {name: "Personalizar"}).click();
  const density = page.getByRole("group", {name: "Densidad del resumen"});
  await density.getByRole("button", {name: "Normal"}).press("Enter");
  await expect(page.locator(".dashboard-shell")).not.toHaveClass(/is-compact/);

  const activity = page.locator(".dashboard-activity");
  const compact = density.getByRole("button", {name: "Compacta", exact: true});
  await compact.focus();
  const initial = await activity.evaluate(async (element) => {
    await document.fonts.ready;
    let height = element.getBoundingClientRect().height;
    let stable = 0;
    while (stable < 3) {
      await new Promise(requestAnimationFrame);
      const next = element.getBoundingClientRect().height;
      stable = next === height ? stable + 1 : 0;
      height = next;
    }
    return height;
  });
  const motion = await activity.evaluateHandle((element) => ({
    frames: new Promise<Array<{height: number; transform: string}>>((resolve) => {
      const frames: Array<{height: number; transform: string}> = [];
      const sample = () => {
        frames.push({height: element.getBoundingClientRect().height, transform: getComputedStyle(element).transform});
        if (frames.length < 30) requestAnimationFrame(sample);
        else resolve(frames);
      };
      document.addEventListener("keydown", () => requestAnimationFrame(sample), {once: true, capture: true});
    }),
  }));
  await compact.press("Enter");
  await expect(page.locator(".dashboard-shell")).toHaveClass(/is-compact/);
  const frames = await motion.evaluate(({frames}) => frames);
  const final = frames[frames.length - 1].height;
  expect(frames.some(({height, transform}) =>
    transform !== "none" && height < initial - 1 && height > final + 1,
  )).toBe(true);
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Resumen conserva lectura al entrar en el estado vacío de actividad en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: "reduce"});
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as BootstrapPayload;
      await route.fulfill({response, json: {...payload, recent: [],
        preferences: {...payload.preferences, density: "normal", hidden_widgets: []}}});
    });

    await openApp(page, "/");
    const empty = page.locator(".dashboard-activity-empty");
    await expect(empty).toHaveText("Aún no hay movimientos.");
    await page.getByRole("button", {name: "Personalizar"}).click();
    const compact = page.getByRole("group", {name: "Densidad del resumen"}).getByRole("button", {name: "Compacta"});
    await compact.focus();
    await page.evaluate(() => window.scrollTo(0, Math.min(80, document.documentElement.scrollHeight - innerHeight)));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const buttonTopBefore = (await compact.boundingBox())!.y;
    expect(scrollBefore).toBeGreaterThan(0);
    await compact.press("Enter");
    await expect(page.locator(".dashboard-shell")).toHaveClass(/is-compact/);
    await expect(empty).toHaveText("Aún no hay movimientos.");
    await expect(compact).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await compact.boundingBox())!.y).toBeCloseTo(buttonTopBefore, 0);
    const geometry = await dashboardGeometry(page);
    expect(geometry.documentWidth).toBeLessThanOrEqual(geometry.viewportWidth);
  });
}


for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@chromium-only" : "@webkit-only";
  addDashboardStep(browserTag, `ocultar el módulo de cuentas conserva foco y lectura en ${viewport.label}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: "reduce"});
    let preferences: Record<string, unknown> = {};
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const payload = await response.json() as {preferences: {hidden_widgets: string[]; [key: string]: unknown}};
      preferences = {...payload.preferences, content_mode: "full", hidden_widgets: payload.preferences.hidden_widgets.filter((id) => id !== "accounts")};
      await route.fulfill({response, json: {...payload, preferences}});
    });
    await page.route("**/api/dashboard/preferences/", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      preferences = {...preferences, ...route.request().postDataJSON() as Record<string, unknown>};
      await route.fulfill({json: {ok: true, preferences}});
    });

    await openApp(page, "/");
    const main = page.locator("#main-content");
    const customize = main.getByRole("button", {name: "Personalizar"});
    await customize.click();
    const dialog = page.getByRole("dialog", {name: "Personalizar resumen"});
    const accountsEditorRow = dialog.locator(".editor-row").filter({hasText: "Saldo por cuenta"});
    const hideAccounts = accountsEditorRow.getByRole("button", {name: "Ocultar Saldo por cuenta"});
    await expect(dialog.getByRole("button", {name: "Cerrar personalización"})).toBeFocused();
    await hideAccounts.scrollIntoViewIfNeeded();
    await hideAccounts.focus();
    await expect(hideAccounts).toBeFocused();
    await expect(hideAccounts).toBeInViewport();
    const dialogScrollBefore = await dialog.evaluate((element) => element.scrollTop);
    const documentScrollBefore = await page.evaluate(() => window.scrollY);
    await hideAccounts.press("Enter");
    const showAccounts = accountsEditorRow.getByRole("button", {name: "Mostrar Saldo por cuenta"});
    await expect(showAccounts).toBeFocused();
    expect(await dialog.evaluate((element) => element.scrollTop)).toBe(dialogScrollBefore);
    expect(await page.evaluate(() => window.scrollY)).toBe(documentScrollBefore);
    await showAccounts.click();
    await expect(hideAccounts).toBeVisible();
    await dialog.getByRole("button", {name: "Listo"}).click();
    await expect(dialog).toBeHidden();
    await openDashboardMore(page);
    await expect(main.locator(".activity-accounts-widget")).toBeVisible();
    const detailsScroll = await page.evaluate(() => window.scrollY);
    expect(detailsScroll).toBe(0);
    await customize.click();
    await hideAccounts.click();
    await expect(showAccounts).toBeVisible();
    await dialog.getByRole("button", {name: "Listo"}).click();
    await expect(dialog).toBeHidden();
    await expect(customize).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(detailsScroll);

    await expect(main.locator(".activity-accounts-widget")).toHaveCount(0);
    await expect(main.getByRole("region", {name: "Avisos y detalles"})).toBeVisible();
    await main.getByRole("button", {name: "Volver al resumen"}).press("Enter");
    await expect(main.getByRole("button", {name: "Avisos y detalles"})).toBeFocused();
    await expect(main.getByRole("heading", {name: "Saldo total", exact: true})).toBeVisible();
  });
}

registerDashboardStepGroup("Resumen conserva flujos, snapshot y estabilidad de interfaz", "@chromium-only");
registerDashboardStepGroup("Resumen conserva flujos, snapshot y estabilidad de interfaz", "@webkit-only");
