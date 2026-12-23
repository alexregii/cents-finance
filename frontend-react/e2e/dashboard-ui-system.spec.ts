import type {Browser, Page, TestInfo} from "playwright/test";
import type {BootstrapPayload} from "../src/shared/model/bootstrap";
import type {DashboardOverview} from "../src/shared/model/dashboard";
import {e2eApiOrigin, expect, focusMotionPairwiseStates, installPageErrorGuard, notifyOnline, openApp, resetE2eDatabase, runAppSteps, test, toggleAmounts} from "./helpers";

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
const scenarioTimeout = 30_000;

test("Resumen carga una sola serie al entrar, la recorre por teclado y abre el movimiento correcto", {tag: "@app-critical"}, async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  const endpoint = "/api/dashboard/overview/";
  const requests: string[] = [];
  page.on("request", (request) => {if (request.url().endsWith(endpoint)) requests.push(request.url());});
  await page.setViewportSize({width: 375, height: 844});
  await openApp(page, "/?tab=transactions");
  await expect(page.locator("[data-ledger-item-id]").first()).toBeVisible();
  expect(requests).toHaveLength(0);
  const loaded = page.waitForResponse((response) => response.url().endsWith(endpoint));
  await page.locator(".bottom-nav").getByRole("button", {name: "Resumen", exact: true}).click();
  const overview: DashboardOverview = await (await loaded).json();
  const bootstrap: BootstrapPayload = await page.request.get("/api/bootstrap/").then((response) => response.json());
  expect(overview.total_balance).toBe(bootstrap.metrics.total_balance);
  expect(overview.daily_balances[0].date).toBe(bootstrap.metrics.start);
  const daily = page.getByRole("slider", {name: "Saldo al cierre de cada día"});
  const cover = page.locator(".dashboard-cover");
  if (overview.daily_balances.length > 1) {
    await daily.focus();
    await daily.press("Home");
    const first = overview.daily_balances[0];
    const amount = first.balance.toLocaleString("es-ES", {style: "currency", currency: "EUR"});
    await expect(daily).toHaveValue("0");
    const date = new Date(`${first.date}T00:00:00`).toLocaleDateString("es-ES", {day: "numeric", month: "short"});
    await expect(cover.getByRole("img")).toHaveAccessibleName(`Saldo del ${date}: ${amount}`);
    await daily.press("ArrowRight");
    await expect(daily).toHaveValue("1");
    await daily.press("End");
    await expect(daily).toHaveValue(String(overview.daily_balances.length - 1));
    const box = (await daily.boundingBox())!;
    await page.mouse.move(box.x + box.width - 1, box.y + 3);
    await page.mouse.down();
    await page.mouse.move(box.x + 1, box.y + 4, {steps: 6});
    await page.mouse.up();
    await expect(daily).toHaveValue("0");
    await expect(daily).toBeFocused();
    await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
    await expect(daily).toHaveValue(String(overview.daily_balances.length - 1));
    await daily.press("Tab");
    await expect(cover.getByRole("heading", {name: "Saldo total"})).toBeVisible();
  } else {
    await expect(daily).toHaveCount(0);
  }
  await expect(page.locator(".dashboard-columns .dashboard-movement")).toHaveCount(4);
  expect(requests).toHaveLength(1);
  const latest = bootstrap.recent[0];
  await page.locator(".dashboard-movement").first().click();
  await expect(page).toHaveURL(/tab=transactions/);
  expect(new URL(page.url()).searchParams.get("exact_description")).toBe(latest.description);
  await expect(page.locator(`[data-ledger-item-id="${latest.id}"]`)).toBeVisible();
  expect(requests).toHaveLength(1);
  assertNoPageErrors();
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
  await expect(dashboard.getByRole("region", {name: "Más información"})).toBeVisible();
  await expect(dashboard.locator(".dashboard-curve, .ui-money-amount number-flow-react")).toHaveCount(0);
  await expect(dashboard.locator(".ui-money-amount:not([aria-label='Importe oculto'])")).toHaveCount(0);
  await expect(dashboard).not.toContainText(/\d+,\d\d\s*€/);
  await dashboard.getByRole("button", {name: "Volver al resumen"}).click();
  await expect(dashboard.getByText("Saldo y evolución ocultos")).toBeVisible();
});

test("Resumen lleva del aviso de patrones al apartado de suscripciones de Plan", async ({page}) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 320, height: 720});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    bootstrap.dashboard.subscriptions = [{description: "Servicio reservado", median_amount: 49, months_seen: 5, typical_day: 2}];
    await route.fulfill({response, json: bootstrap});
  });
  await openApp(page);
  await openDashboardMore(page);
  const notice = page.getByRole("link", {name: "Revisar suscripciones en Plan"});
  await expect(notice).toHaveAttribute("href", "/?tab=planning#planning-candidates-heading");
  await expect(page.locator(".dashboard-shell")).not.toContainText("Servicio reservado");
  await notice.click();
  await expect(page.locator("#planning-candidates-heading")).toBeFocused();
  await expect(page.locator("#planning-candidates-heading")).toBeInViewport();
  await expect(page).toHaveURL(/\?tab=planning#planning-candidates-heading$/);
  assertNoPageErrors();
});

test("Los avisos de Resumen abren el gasto pendiente de categorizar y las colas correctas", {tag: "@app-critical"}, async ({page}, testInfo) => {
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

type DashboardStep = {
  title: string;
  run: (page: Page, testInfo: TestInfo) => Promise<void>;
};

const dashboardStepsByBrowser: Record<"@chromium-only" | "@webkit-only", DashboardStep[]> = {
  "@chromium-only": [],
  "@webkit-only": [],
};

function addDashboardStep(browserTag: "@chromium-only" | "@webkit-only", title: string, run: (page: Page, testInfo: TestInfo) => Promise<void>) {
  dashboardStepsByBrowser[browserTag].push({title, run});
}

async function runDashboardStepList(
  browser: Browser,
  testInfo: TestInfo,
  steps: readonly DashboardStep[],
) {
  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page, testInfo), {defaultTimeoutMs: scenarioTimeout});
}

function testDashboardScenarios<Scenario>(
  title: string,
  scenarios: readonly Scenario[],
  describeScenario: (scenario: Scenario) => string,
  run: (scenario: Scenario, page: Page) => Promise<void>,
) {
  test(title, async ({browser}, testInfo) => {
    await runDashboardStepList(
      browser,
      testInfo,
      scenarios.map((scenario) => ({
        title: describeScenario(scenario),
        run: (page) => run(scenario, page),
      })),
    );
  });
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
  const steps = dashboardStepsByBrowser[browserTag];
  const midpoint = Math.ceil(steps.length / 2);
  const chunks = steps.length >= 4
    ? [
      {suffix: " (1/2)", slice: steps.slice(0, midpoint)},
      {suffix: " (2/2)", slice: steps.slice(midpoint)},
    ]
    : [{suffix: "", slice: steps}];
  for (const chunk of chunks) {
    test(`${title}${chunk.suffix} ${browserTag}`, async ({browser}, testInfo) => {
      await runDashboardStepList(browser, testInfo, chunk.slice);
    });
  }
}

async function dashboardGeometry(page: import("playwright/test").Page) {
  return page.locator("#main-content").evaluate((main) => {
    const visible = (element: Element) => {
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
    };
    const controls = [...main.querySelectorAll<HTMLElement>(".ui-button, .ui-icon-button, .ui-text-button, .ui-segmented__item")].filter(visible);
    return {
      heights: controls.map((control) => control.getBoundingClientRect().height),
      legacyControls: main.querySelectorAll(".button, .icon-button, .text-button, .action-link, .primary-action").length,
      documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      viewportWidth: document.documentElement.clientWidth,
    };
  });
}

async function viewportAnchor(element: import("playwright/test").Locator) {
  return element.evaluate((target) => {
    const rect = target.getBoundingClientRect();
    return {fullyVisible: rect.top >= 0 && rect.bottom <= window.innerHeight};
  });
}

function expectFocusTargetVisible(anchor: Awaited<ReturnType<typeof viewportAnchor>>) {
  expect(anchor.fullyVisible).toBe(true);
}

async function openDashboardMore(page: import("playwright/test").Page) {
  const trigger = page.getByRole("button", {name: "Más información"});
  await trigger.click();
  await expect(page.getByRole("region", {name: "Más información"})).toBeVisible();
}

for (const width of [320, 375, 390, 1024, 1280]) {
  test(`Resumen consume controles estables a ${width}px ${width <= 480 ? "@chromium-only" : "@webkit-only"}`, {tag: "@app-critical"}, async ({page}, testInfo) => {
    const assertNoPageErrors = installPageErrorGuard(page);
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
      expect(review.y).toBeCloseTo(balance.y);
      expect(review.x).toBeGreaterThan(balance.x + balance.width);
      expect(Math.abs(review.width - balance.width)).toBeLessThan(1);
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

    assertNoPageErrors();
  });
}


addDashboardStep("@chromium-only", "el dashboard conserva el resumen y el foco mientras se actualiza el bootstrap", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/");

  let releaseBootstrap!: () => void;
  let markRefreshStarted!: () => void;
  const allowRefresh = new Promise<void>((resolve) => {releaseBootstrap = resolve;});
  const refreshStarted = new Promise<void>((resolve) => {markRefreshStarted = resolve;});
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
    assertNoPageErrors();
  } finally {
    releaseBootstrap();
  }
});

addDashboardStep("@webkit-only", "Inicio conserva el resumen tras un fallo temporal y retira los datos si se deniega el acceso", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  assertNoPageErrors();
});

for (const reducedMotion of [false, true] as const) {
  const browserTag = reducedMotion ? "@chromium-only" : "@webkit-only";
  addDashboardStep(browserTag, `volver a la aplicación actualiza en segundo plano y mantiene la geometría móvil${reducedMotion ? " con movimiento reducido" : ""}`, async (page, testInfo) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    resetE2eDatabase(testInfo);
    const apiOrigin = e2eApiOrigin(testInfo);
    await page.setViewportSize({width: 390, height: 844});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await openApp(page, "/");

    let releaseRefresh!: () => void;
    let markRefreshStarted!: () => void;
    const refreshGate = new Promise<void>((resolve) => {releaseRefresh = resolve;});
    const refreshStarted = new Promise<void>((resolve) => {markRefreshStarted = resolve;});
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
    assertNoPageErrors();
  });
}


addDashboardStep("@webkit-only", "reemplazar el snapshot devuelve el foco al disparador por teclado y puntero", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  await saveSnapshot.scrollIntoViewIfNeeded();
  await saveSnapshot.focus();
  const keyboardScroll = await page.evaluate(() => window.scrollY);
  await saveSnapshot.press("Enter");
  const dialog = page.getByRole("dialog", {name: "¿Reemplazar el cierre mensual?"});
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(saveSnapshot).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(keyboardScroll);

  await saveSnapshot.click();
  await expect(dialog).toBeVisible();
  const pointerScroll = await page.evaluate(() => window.scrollY);
  await dialog.getByRole("button", {name: "Cancelar"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(saveSnapshot).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(pointerScroll);
  assertNoPageErrors();
});

addDashboardMotion("Guardar snapshot conserva foco, lectura y reintento", async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json() as {preferences: {last_snapshot_month: string}};
    bootstrap.preferences.last_snapshot_month = "";
    await route.fulfill({response, body: JSON.stringify(bootstrap)});
  });

  let postCount = 0;
  let releaseFirstPost!: () => void;
  let reachedFirstPost!: () => void;
  let releaseSuccess!: () => void;
  let reachedSuccess!: () => void;
  const firstPostReached = new Promise<void>((resolve) => {reachedFirstPost = resolve;});
  const firstPostReleased = new Promise<void>((resolve) => {releaseFirstPost = resolve;});
  const successReached = new Promise<void>((resolve) => {reachedSuccess = resolve;});
  const successReleased = new Promise<void>((resolve) => {releaseSuccess = resolve;});
  await page.route("**/api/dashboard/snapshot/", async (route) => {
    postCount += 1;
    if (postCount === 1) {
      reachedFirstPost();
      await firstPostReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo guardar el cierre."})});
      return;
    }
    reachedSuccess();
    await successReleased;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({ok: true, replaced: false, snapshot: {
        month: "2026-09",
        captured_at: "2026-09-24T00:00:00Z",
        payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
      }}),
    });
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
  expect(postCount).toBe(1);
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
  expect(postCount).toBe(2);
  await page.evaluate(() => {
    const probe = window as Window & {snapshotPreviewHeights?: number[]; snapshotPreviewFinished?: Promise<void>};
    const heights: number[] = [];
    probe.snapshotPreviewHeights = heights;
    probe.snapshotPreviewFinished = new Promise<void>((resolve) => {
      let frames = 0;
      const sample = () => {
        const preview = document.querySelector(".snapshot-preview");
        if (preview) heights.push(preview.getBoundingClientRect().height);
        if (frames++ < 30) requestAnimationFrame(sample);
        else resolve();
      };
      requestAnimationFrame(sample);
    });
  });
  releaseSuccess();

  const preview = page.locator(".snapshot-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Saldo");
  await expect(saveSnapshot).toBeFocused();
  await expect(saveSnapshot).toHaveAccessibleName("Guardar cierre");
  await expect(preview).toContainText("Cierre guardado.");
  await page.evaluate(async () => {
    const probe = window as Window & {snapshotPreviewFinished?: Promise<void>};
    await probe.snapshotPreviewFinished;
  });
  const previewHeights = await page.evaluate(() => (window as Window & {snapshotPreviewHeights?: number[]}).snapshotPreviewHeights || []);
  expect(previewHeights.length).toBeGreaterThan(20);
  const heightRange = Math.max(...previewHeights) - Math.min(...previewHeights);
  if (reducedMotion) expect(heightRange).toBeLessThan(1);
  else expect(heightRange).toBeGreaterThan(2);
  const closeSnapshot = preview.getByRole("button", {name: "Cerrar vista previa"});
  await closeSnapshot.focus();
  await closeSnapshot.press("Enter");
  await expect(preview).toHaveCount(0);
  await expect(saveSnapshot).toBeFocused();
  await expect(page.getByRole("button", {name: "Ver cierre"})).toBeVisible();
  expectFocusTargetVisible(await viewportAnchor(saveSnapshot));
  assertNoPageErrors();
});

for (const viewport of [{label: "móvil", width: 390, height: 844}, {label: "desktop", width: 1280, height: 900}]) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `cerrar snapshot restaura el foco visible en ${viewport.label} con teclado y puntero`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const bootstrap = await response.json() as {preferences: {last_snapshot_month: string}};
      bootstrap.preferences.last_snapshot_month = "2026-09";
      await route.fulfill({response, body: JSON.stringify(bootstrap)});
    });
    await page.route("**/api/dashboard/snapshot/**", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({snapshot: {
        month: "2026-09",
        captured_at: "2026-09-24T00:00:00Z",
        payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
      }}),
    }));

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
    expectFocusTargetVisible(await viewportAnchor(viewSnapshot));

    await viewSnapshot.click();
    await expect(closeSnapshot).toBeVisible();
    await closeSnapshot.focus();
    await closeSnapshot.click();
    await expect(page.locator(".snapshot-preview")).toHaveCount(0);
    await expect(viewSnapshot).toBeFocused();
    expectFocusTargetVisible(await viewportAnchor(viewSnapshot));
    await expect(page.locator(".snapshot-widget").getByText("Guardado · septiembre de 2026")).toBeVisible();
    assertNoPageErrors();
  });
}


addDashboardMotion("Ver cierre conserva foco y lectura", async ({viewport, reducedMotion}, page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json() as {preferences: {last_snapshot_month: string}};
    bootstrap.preferences.last_snapshot_month = "2026-09";
    await route.fulfill({response, body: JSON.stringify(bootstrap)});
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
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({snapshot: {
        month: "2026-09",
        captured_at: "2026-09-24T00:00:00Z",
        payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
      }}),
    });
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
  await page.evaluate(() => {
    const probe = window as Window & {snapshotPreviewHeights?: number[]; snapshotPreviewFinished?: Promise<void>};
    const heights: number[] = [];
    probe.snapshotPreviewHeights = heights;
    probe.snapshotPreviewFinished = new Promise<void>((resolve) => {
      let frames = 0;
      const sample = () => {
        const preview = document.querySelector(".snapshot-preview");
        if (preview) heights.push(preview.getBoundingClientRect().height);
        if (frames++ < 30) requestAnimationFrame(sample);
        else resolve();
      };
      requestAnimationFrame(sample);
    });
  });
  releaseSuccess();

  const preview = page.locator(".snapshot-preview");
  await expect(preview).toBeVisible();
  await expect(preview).toContainText("Saldo");
  await expect(viewSnapshot).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  const buttonTopAfterSuccess = await viewSnapshot.evaluate((element) => element.getBoundingClientRect().top);
  expect(Math.abs(buttonTopAfterSuccess - buttonTopBefore)).toBeLessThan(1);
  await page.evaluate(async () => {
    const probe = window as Window & {snapshotPreviewFinished?: Promise<void>};
    await probe.snapshotPreviewFinished;
  });
  const previewHeights = await page.evaluate(() => (window as Window & {snapshotPreviewHeights?: number[]}).snapshotPreviewHeights || []);
  expect(previewHeights.length).toBeGreaterThan(20);
  const heightRange = Math.max(...previewHeights) - Math.min(...previewHeights);
  if (reducedMotion) expect(heightRange).toBeLessThan(1);
  else expect(heightRange).toBeGreaterThan(2);
  await expect(page.locator(".snapshot-widget").getByText("Guardado · septiembre de 2026")).toBeVisible();
  assertNoPageErrors();
});

for (const viewport of [{label: "móvil", width: 390, height: 844}, {label: "desktop", width: 1280, height: 900}]) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Ver cierre conserva el preview anterior si falla la recarga en ${viewport.label}`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const bootstrap = await response.json() as {preferences: {last_snapshot_month: string}};
      bootstrap.preferences.last_snapshot_month = "2026-09";
      await route.fulfill({response, body: JSON.stringify(bootstrap)});
    });
    let requestCount = 0;
    let releaseRefresh!: () => void;
    let reachRefresh!: () => void;
    const refreshReached = new Promise<void>((resolve) => {reachRefresh = resolve;});
    const refreshReleased = new Promise<void>((resolve) => {releaseRefresh = resolve;});
    await page.route("**/api/dashboard/snapshot/**", async (route) => {
      requestCount += 1;
      if (requestCount === 1) {
        await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({snapshot: {
          month: "2026-09",
          captured_at: "2026-09-24T00:00:00Z",
          payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
        }})});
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
    assertNoPageErrors();
  });
}


test("Dashboard conserva el foco al abrir y cerrar desde la campana de avisos", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/");
  const bell = page.locator("#dashboard-alert-summary");
  const back = page.getByRole("button", {name: "Volver al resumen"});
  await bell.press("Enter");
  await expect(back).toBeFocused();
  await back.press("Enter");
  await expect(bell).toBeFocused();
  expectFocusTargetVisible(await viewportAnchor(bell));
});

// DX-48 keeps all four pairwise rows in each engine; the open debt covers triples only.
testDashboardScenarios(
  "Dashboard Más información conserva el foco y devuelve a la posición inicial",
  focusMotionPairwiseStates(dashboardViewports),
  ({viewport, input, reducedMotion}) => `Dashboard Más información conserva foco con ${input} en ${viewport.label} (movimiento ${reducedMotion ? "reducido" : "normal"})`,
  async ({viewport, input, reducedMotion}, page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await openApp(page, "/");
    const trigger = page.getByRole("button", {name: "Más información"});
    await trigger.scrollIntoViewIfNeeded();
    await trigger.focus();
    const triggerTopBefore = await trigger.evaluate((element) => element.getBoundingClientRect().top);
    const main = page.getByRole("region", {name: "Estado del mes"});
    const region = page.getByRole("region", {name: "Más información"});
    const back = page.getByRole("button", {name: "Volver al resumen"});
    if (input === "teclado") await trigger.press("Enter");
    else await trigger.click();
    await expect(region).toBeVisible();
    await expect(main).toBeHidden();
    await expect(back).toBeFocused();
    expectFocusTargetVisible(await viewportAnchor(back));
    expect(await page.evaluate(() => window.scrollY)).toBe(0);
    if (input === "teclado") await back.press("Enter");
    else await back.click();
    await expect(trigger).toBeFocused();
    await expect(region).toBeHidden();
    await expect(main).toBeVisible();
    expectFocusTargetVisible(await viewportAnchor(trigger));
    const top = await trigger.evaluate((element) => element.getBoundingClientRect().top);
    expect(Math.abs(top - triggerTopBefore)).toBeLessThan(2);
    assertNoPageErrors();
  },
);

for (const viewport of [{label: "móvil", width: 390, height: 844}, {label: "desktop", width: 1280, height: 900}]) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Dashboard mantiene el estado adicional al cerrar y reabrir en ${viewport.label}`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.route("**/api/bootstrap/", async (route) => {
      const response = await route.fetch();
      const bootstrap = await response.json() as {preferences: {last_snapshot_month: string}};
      bootstrap.preferences.last_snapshot_month = "2026-09";
      await route.fulfill({response, body: JSON.stringify(bootstrap)});
    });
    await page.route("**/api/dashboard/snapshot/**", (route) => route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({snapshot: {
        month: "2026-09",
        captured_at: "2026-09-24T00:00:00Z",
        payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
      }}),
    }));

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
    assertNoPageErrors();
  });
}


addDashboardStep("@webkit-only", "cambiar la densidad y reordenar módulos conserva foco y scroll con movimiento reducido", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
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
  assertNoPageErrors();
});

addDashboardStep("@chromium-only", "anima el cambio de tamaño de las regiones cuando el usuario permite movimiento", async (page) => {
  const assertNoPageErrors = installPageErrorGuard(page);
  await page.setViewportSize({width: 1280, height: 900});
  await page.emulateMedia({reducedMotion: "no-preference"});
  await openApp(page, "/");
  await page.getByRole("button", {name: "Personalizar"}).click();
  const density = page.getByRole("group", {name: "Densidad del resumen"});
  await density.getByRole("button", {name: "Normal"}).press("Enter");
  await expect(page.locator(".dashboard-shell")).not.toHaveClass(/is-compact/);

  await page.evaluate(() => {
    const probe = window as Window & {dashboardLayoutAnimated?: boolean};
    let frames = 0;
    const sample = () => {
      const activity = document.querySelector(".dashboard-activity");
      if (activity && getComputedStyle(activity).transform !== "none") probe.dashboardLayoutAnimated = true;
      if (!probe.dashboardLayoutAnimated && frames++ < 45) requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  });
  await density.getByRole("button", {name: "Compacta"}).press("Enter");
  await expect(page.locator(".dashboard-shell")).toHaveClass(/is-compact/);
  await expect.poll(() => page.evaluate(() => (window as Window & {dashboardLayoutAnimated?: boolean}).dashboardLayoutAnimated)).toBe(true);
  assertNoPageErrors();
});

for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  addDashboardStep(browserTag, `Resumen conserva lectura al entrar en el estado vacío de actividad en ${viewport.label}`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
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
    assertNoPageErrors();
  });
}


for (const viewport of [{label: "móvil", width: 390, height: 700}, {label: "desktop", width: 1280, height: 480}]) {
  const browserTag = viewport.width <= 480 ? "@chromium-only" : "@webkit-only";
  addDashboardStep(browserTag, `ocultar el módulo de cuentas conserva foco y lectura en ${viewport.label}`, async (page) => {
    const assertNoPageErrors = installPageErrorGuard(page);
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
    const hideAccountsAgain = accountsEditorRow.getByRole("button", {name: "Ocultar Saldo por cuenta"});
    await expect(hideAccountsAgain).toBeVisible();
    await dialog.getByRole("button", {name: "Listo"}).click();
    await expect(dialog).toBeHidden();
    await openDashboardMore(page);
    await expect(main.locator(".activity-accounts-widget")).toBeVisible();
    const detailsScroll = await page.evaluate(() => window.scrollY);
    expect(detailsScroll).toBe(0);
    await customize.click();
    const reopenedDialog = page.getByRole("dialog", {name: "Personalizar resumen"});
    const reopenedAccountsRow = reopenedDialog.locator(".editor-row").filter({hasText: "Saldo por cuenta"});
    await reopenedAccountsRow.getByRole("button", {name: "Ocultar Saldo por cuenta"}).click();
    await expect(reopenedAccountsRow.getByRole("button", {name: "Mostrar Saldo por cuenta"})).toBeVisible();
    await reopenedDialog.getByRole("button", {name: "Listo"}).click();
    await expect(reopenedDialog).toBeHidden();
    await expect(customize).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(detailsScroll);

    await expect(main.locator(".activity-accounts-widget")).toHaveCount(0);
    await expect(main.getByRole("region", {name: "Más información"})).toBeVisible();
    await main.getByRole("button", {name: "Volver al resumen"}).press("Enter");
    await expect(main.getByRole("button", {name: "Más información"})).toBeFocused();
    await expect(main.getByRole("heading", {name: "Saldo total", exact: true})).toBeVisible();
    assertNoPageErrors();
  });
}

registerDashboardStepGroup("Resumen conserva flujos, snapshot y estabilidad de interfaz", "@chromium-only");
registerDashboardStepGroup("Resumen conserva flujos, snapshot y estabilidad de interfaz", "@webkit-only");
