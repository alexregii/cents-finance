import {mkdir} from "node:fs/promises";
import path from "node:path";
import {fileURLToPath} from "node:url";
import type {Page, TestInfo} from "playwright/test";
import type {CategoryRule} from "../src/features/settings/types";
import type {Category} from "../src/shared/model/categories";
import type {ImportPayload} from "../src/shared/model/imports";
import type {PlanningCalendarPayload} from "../src/shared/model/planning";
import type {BootstrapPayload} from "../src/shared/model/bootstrap";
import {defaultDashboardPreferences} from "../src/features/dashboard/dashboardModel";
import {mockSnapshotRead, registerAppStepGroup, septemberSnapshot, type AppStep} from "./dashboard-helpers";
import {expectBusyButtonFocused} from "./dialog-helpers";
import {expect, expectStableVerticalPosition, focusMotionPairwiseStates, notifyOnline, openApp, openCreation, submitAgain, toggleAmounts} from "./helpers";

const evidenceRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", ".e2e", "u6-global-closure");

const offlineSmokeSection = {path: "/", heading: "Resumen"};
const transactionsSection = {path: "/?tab=transactions", heading: "Movimientos"};

const viewports = [
  {slug: "desktop-1440x1000", width: 1440, height: 1000},
  {slug: "mobile-390x844", width: 390, height: 844},
] as const;

const globalPairwiseMatrix = {
  dashboard: [
    {viewport: viewports[1], theme: "mineral", privacyMode: true},
    {viewport: viewports[0], theme: "mineral", privacyMode: false},
  ],
  transactions: [
    {viewport: viewports[1], theme: "basalt", privacyMode: false},
    {viewport: viewports[0], theme: "basalt", privacyMode: false},
  ],
  review: [{viewport: viewports[1], theme: "basalt", privacyMode: true}],
  planning: [{viewport: viewports[0], theme: "mineral", privacyMode: true}],
  accounts: [{viewport: viewports[0], theme: "basalt", privacyMode: true}],
  statistics: [{viewport: viewports[0], theme: "mineral", privacyMode: true}],
} as const;

const settingsCategoriesPath = "/?tab=settings&settings_section=classification";
const settingsIndexPath = "/?tab=settings";
const settingsRulesPath = "/?tab=settings&settings_section=classification&focus=rules";
const settingsNewRulePath = "/?tab=settings&settings_section=classification&focus=new-rule";
const settingsImportsPath = "/?tab=settings&settings_section=imports";

function assignedBrowser(viewport: {width: number}, reducedMotion?: boolean) {
  if (reducedMotion === undefined) return viewport.width <= 480 ? "@webkit-only" : "@chromium-only";
  return (viewport.width <= 480) !== reducedMotion ? "@chromium-only" : "@webkit-only";
}

async function setAppPreferences(page: Page, theme: "mineral" | "basalt", privacyMode: boolean) {
  await page.addInitScript(({theme: storedTheme, privacyMode: storedPrivacyMode}) => {
    window.localStorage.removeItem("app.privacy-mode");
    window.localStorage.setItem("app.preferences.v1", JSON.stringify({
      version: 1,
      theme: storedTheme,
      privacyMode: storedPrivacyMode,
    }));
  }, {theme, privacyMode});
}

async function navigateToTabFromShell(page: Page, label: string) {
  const desktopNavigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"});
  if (await desktopNavigation.isVisible()) {
    await desktopNavigation.getByRole("button", {name: label, exact: true}).click();
  } else {
    await page.getByRole("button", {name: "Más", exact: true}).click();
    await page.getByRole("dialog", {name: "Más secciones"}).getByRole("button", {name: label, exact: true}).click();
  }
}

async function setMountedThemeThroughSettings(page: Page, theme: "mineral" | "basalt") {
  const frame = page.locator(".app-frame");
  if (await frame.getAttribute("data-theme") === theme) return;
  await navigateToTabFromShell(page, "Ajustes");
  await waitForSection(page, "Ajustes");
  await page.getByRole("group", {name: "Tema de la aplicación"})
    .getByRole("button", {name: theme === "mineral" ? "Mineral Claro" : "Basalt Oscuro", exact: true}).click();
  await expect(frame).toHaveAttribute("data-theme", theme);
  await navigateToTabFromShell(page, "Estadísticas");
  await waitForSection(page, "Estadísticas");
}

async function installPwaUpdateFixture(page: Page) {
  await page.addInitScript(() => {
    const worker = Object.assign(new EventTarget(), {state: "installing"});
    const registration = Object.assign(new EventTarget(), {
      installing: null as typeof worker | null,
      waiting: null as {postMessage: (message: {type: string}) => void} | null,
    });
    const serviceWorker = navigator.serviceWorker;
    Object.defineProperty(serviceWorker, "controller", {configurable: true, value: {}});
    Object.defineProperty(serviceWorker, "register", {configurable: true, value: async () => registration as unknown as ServiceWorkerRegistration});
    Object.defineProperty(window, "__triggerPwaUpdate", {configurable: true, value: () => {
      (window as Window & {__pwaUpdateMessages?: unknown[]}).__pwaUpdateMessages = [];
      registration.waiting = {postMessage: (message) => {
        (window as Window & {__pwaUpdateMessages?: unknown[]}).__pwaUpdateMessages?.push(message);
      }};
      registration.installing = worker;
      registration.dispatchEvent(new Event("updatefound"));
      worker.state = "installed";
      worker.dispatchEvent(new Event("statechange"));
    }});
  });
}

async function waitForStableScroll(page: Page) {
  await page.evaluate(() => new Promise<void>((resolve) => {
    let previous = window.scrollY;
    let stableFrames = 0;
    let frames = 0;
    const sample = () => {
      const current = window.scrollY;
      stableFrames = Math.abs(current - previous) < 1 ? stableFrames + 1 : 0;
      previous = current;
      if (stableFrames >= 3 || frames++ >= 120) resolve();
      else requestAnimationFrame(sample);
    };
    requestAnimationFrame(sample);
  }));
}

async function installDashboardSnapshotFixture(page: Page) {
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    const bootstrap = await response.json() as BootstrapPayload;
    bootstrap.preferences = {...defaultDashboardPreferences(), last_snapshot_month: septemberSnapshot.month};
    await route.fulfill({response, body: JSON.stringify(bootstrap)});
  });
  await mockSnapshotRead(page);
}

async function installPlanningCalendarFixture(page: Page, fixtureState: {activeDate: string}) {
  await page.route("**/api/planning/calendar/**", async (route) => {
    const response = await route.fetch();
    const calendar = await response.json() as PlanningCalendarPayload;
    const activeDay = calendar.days.find((day) => day.in_month);
    if (!activeDay) throw new Error("La fixture E2E de calendario no contiene días del mes");
    fixtureState.activeDate = activeDay.date;
    activeDay.confirmed = [{
      id: "global-preferences-calendar-e2e",
      date: activeDay.date,
      description: "Pago protegido E2E",
      amount: -12.34,
      kind: "expense",
      state: "confirmed",
      account: "Cuenta diaria E2E",
      is_transfer: false,
    }];
    activeDay.income = 0;
    activeDay.expense = -12.34;
    activeDay.actual_count = 1;
    activeDay.has_income = false;
    activeDay.has_expense = true;
    activeDay.has_transfer = false;
    await route.fulfill({response, body: JSON.stringify(calendar)});
  });
}

const csvProfile = {
  id: 9730,
  name: "Perfil creado E2E",
  delimiter: ",",
  date_format: "%Y-%m-%d",
  date_column: "date",
  description_column: "description",
  amount_column: "amount",
  category_column: "category",
  subcategory_column: "subcategory",
};

async function installSettingsImportsFixture(page: Page, fixtureState: {profileCreated?: boolean}) {
  await page.route("**/api/imports/", async (route) => {
    const response = await route.fetch();
    const payload = await response.json() as ImportPayload;
    const createdProfile = fixtureState.profileCreated ? csvProfile : null;
    payload.profiles = createdProfile ? [createdProfile] : [];
    payload.default_profile_id = createdProfile?.id || null;
    payload.batches = [];
    await route.fulfill({response, body: JSON.stringify(payload)});
  });
}

async function installSettingsProfileCreateFixture(page: Page, fixtureState: {profileCreated?: boolean}) {
  const requests: Array<{contentType: string; body: string}> = [];
  const {promise: firstResponseGate, resolve: releaseFirstResponse} = Promise.withResolvers<void>();
  const {promise: firstRequestArrived, resolve: notifyFirstRequest} = Promise.withResolvers<void>();

  await page.route("**/api/import-profiles/", async (route) => {
    const request = route.request();
    expect(request.method()).toBe("POST");
    requests.push({contentType: request.headers()["content-type"] || "", body: request.postData() || ""});
    if (requests.length === 1) {
      notifyFirstRequest();
      await firstResponseGate;
      await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "Ya existe un perfil con ese nombre."})});
      return;
    }
    if (requests.length === 2) {
      fixtureState.profileCreated = true;
      await route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({ok: true, profile: csvProfile})});
      return;
    }
    await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Creación inesperada en fixture."})});
  });

  return {requests, firstRequestArrived, releaseFirstResponse};
}

async function installCategoryCatalogFixture(page: Page, orderOnly = false) {
  const root: Category = {id: 9041, name: "Comida", display_name: "Comida", kind: "expense", color: "#ff9500", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false, transaction_count: 4, child_count: 1};
  const categories = orderOnly ? [
    {...root, child_count: 0},
    {...root, id: 9044, name: "Bebidas", display_name: "Bebidas", sort_order: 2, child_count: 0},
    {...root, id: 9045, name: "Hogar", display_name: "Hogar", sort_order: 3, transaction_count: 0, child_count: 0},
  ] : [
    root,
    {...root, id: 9042, name: "Gas", display_name: "Comida · Gas", parent_id: root.id, sort_order: 0, transaction_count: 0, child_count: 0},
    {...root, id: 9043, name: "Inactiva", display_name: "Inactiva", active: false, parent_id: null, sort_order: 2, child_count: 0},
    {...root, id: 9044, name: "Favorita", display_name: "Favorita", is_favorite: true, parent_id: null, sort_order: 3, child_count: 0},
    {...root, id: 9045, name: "Sin uso", display_name: "Sin uso", parent_id: null, sort_order: 4, transaction_count: 0, child_count: 0},
  ];
  let bootstrapPromise: Promise<Record<string, unknown>> | null = null;
  await page.route("**/api/bootstrap/", async (route) => {
    if (!bootstrapPromise) bootstrapPromise = route.fetch().then((response) => response.json() as Promise<Record<string, unknown>>);
    const payload = structuredClone(await bootstrapPromise);
    payload.categories = categories;
    await route.fulfill({json: payload});
  });
  return {categories};
}

function automationRule(): CategoryRule {
  return {
    id: 80311,
    description: "Regla estabilidad E2E",
    kind: "expense",
    category: {id: 2, name: "Comida", display_name: "Comida", kind: "expense", color: "#ff9500", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false, transaction_count: 1, child_count: 0},
    active: true,
    updated_at: "2026-09-24T00:00:00Z",
    priority: 1,
    match_mode: "contains",
    account: null,
    amount_min: null,
    amount_max: null,
    last_tested_at: "",
    last_test_result: {},
    application_count: 0,
  };
}

async function installAutomationRuleFixture(page: Page, initialRules = [automationRule()]) {
  const state = {rules: initialRules};
  await page.route("**/api/category-rules/", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    await route.fulfill({json: {rules: state.rules}});
  });
  await page.route("**/api/category-rules/conflicts/", (route) => route.fulfill({json: {conflicts: []}}));
  return state;
}

async function installBackupFixture(page: Page) {
  const backup = {name: "manual-fixture.zip", created_at: "2026-09-24T10:00:00Z", size: 2048};
  let backupRequests = 0;
  let backupCreated = false;
  const {promise: backupFailureReached, resolve: reachBackupFailure} = Promise.withResolvers<void>();
  const {promise: backupFailureReleased, resolve: releaseBackupFailure} = Promise.withResolvers<void>();
  const {promise: backupSuccessReached, resolve: reachBackupSuccess} = Promise.withResolvers<void>();
  const {promise: backupSuccessReleased, resolve: releaseBackupSuccess} = Promise.withResolvers<void>();
  await page.route("**/api/recovery/", async (route) => {
    if (route.request().method() === "GET") {
      await route.fulfill({json: {ok: true, latest_backup: backupCreated ? backup : null, backup_status: {worker: "healthy", schedule: "missing", heartbeat_at: "2026-10-21T10:00:00Z", last_failure_at: null, last_success_at: null}, restore: {available: false, status: null}}});
      return;
    }
    expect(route.request().method()).toBe("POST");
    backupRequests += 1;
    if (backupRequests === 1) {
      reachBackupFailure();
      await backupFailureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo crear la copia de seguridad."})});
      return;
    }
    reachBackupSuccess();
    await backupSuccessReleased;
    backupCreated = true;
    await route.fulfill({json: {ok: true, latest_backup: backup, backup_status: {worker: "healthy", schedule: "missing", heartbeat_at: "2026-10-21T10:00:00Z", last_failure_at: null, last_success_at: null}, restore: {available: false, status: null}}});
  });
  return {
    backupFailureReached, releaseBackupFailure, backupSuccessReached, releaseBackupSuccess,
    get backupRequests() {return backupRequests;},
  };
}

async function installRecoveryStatusRetryFixture(page: Page) {
  let requests = 0;
  const {promise: failureReached, resolve: reachFailure} = Promise.withResolvers<void>();
  const {promise: failureReleased, resolve: releaseFailure} = Promise.withResolvers<void>();
  const {promise: successReached, resolve: reachSuccess} = Promise.withResolvers<void>();
  const {promise: successReleased, resolve: releaseSuccess} = Promise.withResolvers<void>();
  await page.route("**/api/recovery/", async (route) => {
    expect(route.request().method()).toBe("GET");
    requests += 1;
    if (requests === 1) {
      reachFailure();
      await failureReleased;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Storage no disponible."})});
      return;
    }
    reachSuccess();
    await successReleased;
    await route.fulfill({json: {ok: true, latest_backup: null, backup_status: {worker: "healthy", schedule: "missing", heartbeat_at: "2026-10-21T10:00:00Z", last_failure_at: null, last_success_at: null}, restore: {available: false, status: null}}});
  });
  return {failureReached, releaseFailure, successReached, releaseSuccess, get requests() {return requests;}};
}

async function waitForSection(page: Page, heading: string) {
  await expect(page.getByRole("heading", {name: heading, exact: true})).toBeVisible();
  if (heading === "Estadísticas") {
    await expect(page.locator('.stats-view[aria-busy="false"]')).toBeVisible();
  }
  await expect(page.locator('#main-content [aria-busy="true"]')).toHaveCount(0);
}

async function assertNoDocumentOverflow(page: Page) {
  const geometry = await page.evaluate(() => ({
    clientWidth: document.documentElement.clientWidth,
    scrollWidth: document.documentElement.scrollWidth,
  }));
  expect(geometry.scrollWidth, "La vista no debe desbordar horizontalmente el documento").toBeLessThanOrEqual(geometry.clientWidth + 1);
}

async function assertNoVisibleEuroLeak(page: Page) {
  const evidence = await page.locator("#main-content").evaluate((root: HTMLElement) => {
    const names = ["aria-label", "aria-description", "aria-valuetext", "title"];
    const attributes = Array.from(root.querySelectorAll<HTMLElement>(names.map(name => `[${name}]`).join(",")))
      .filter((element) => {
        const style = window.getComputedStyle(element);
        const rect = element.getBoundingClientRect();
        return style.display !== "none" && style.visibility !== "hidden" && rect.width > 0 && rect.height > 0;
      })
      .flatMap((element) => names.map(name => element.getAttribute(name)))
      .filter((value): value is string => Boolean(value));
    return [root.innerText, ...attributes];
  });
  // The next line after a masked amount on the calendar may be a day number.
  const moneyPattern = /\d[\d.,\s]*(?:mil|M|k)?\s*€|€\p{Zs}*\d/u;
  expect(evidence.filter((value) => moneyPattern.test(value)), "No deben quedar importes en el texto ni en los atributos accesibles").toEqual([]);
}

async function screenshotEvidence(page: Page, testInfo: TestInfo, filename: string) {
  const directory = path.join(evidenceRoot, testInfo.project.name);
  await mkdir(directory, {recursive: true});
  await page.screenshot({path: path.join(directory, filename), fullPage: true, animations: "disabled"});
}

type ClosureScope = "core-chromium" | "core-webkit" | "settings-chromium" | "settings-webkit" | "recovery-shared";

const closureSteps: Record<ClosureScope, AppStep[]> = {
  "core-chromium": [],
  "core-webkit": [],
  "settings-chromium": [],
  "settings-webkit": [],
  "recovery-shared": [],
};

function addClosureStep(
  scope: ClosureScope,
  title: string,
  run: (page: Page, testInfo: TestInfo) => Promise<void>,
  timeoutMs?: number,
) {
  closureSteps[scope].push({title, timeoutMs, run});
}

function registerClosureGroup(scope: ClosureScope, title: string) {
  registerAppStepGroup(title, closureSteps[scope]);
}

// DX-61 keeps the twelve pairs in the G5-G10 union; page cases are assigned by browser risk.
addClosureStep("core-webkit", "G5 Resumen matriz pairwise global", async (page, testInfo) => {
  const states = globalPairwiseMatrix.dashboard;
  const firstState = states[0];
  await page.setViewportSize({width: firstState.viewport.width, height: firstState.viewport.height});
  await setAppPreferences(page, firstState.theme, firstState.privacyMode);
  await installDashboardSnapshotFixture(page);
  await openApp(page, "/");

  for (const [index, state] of states.entries()) {
    if (index > 0) {
      await page.setViewportSize({width: state.viewport.width, height: state.viewport.height});
      await toggleAmounts(page, false);
      await expect(page.locator(".dashboard-balance").getByLabel(/^Saldo total: .*\d[\d.,\s]*€/u)).toBeVisible();
    }

    const frame = page.locator(".app-frame");
    await expect(frame).toHaveAttribute("data-theme", state.theme);
    await expect(page.locator("html")).toHaveAttribute("data-theme", state.theme);
    if (state.privacyMode) {
      await expect(frame).toHaveClass(/is-privacy-mode/);
      await assertNoVisibleEuroLeak(page);
    } else {
      await expect(frame).not.toHaveClass(/is-privacy-mode/);
    }
    await assertNoDocumentOverflow(page);
    await screenshotEvidence(page, testInfo, `${state.viewport.slug}-${state.theme}-${state.privacyMode ? "privacy" : "normal"}-dashboard.png`);

    if (state.privacyMode) {
      const moreDetails = page.getByRole("button", {name: "Avisos y detalles"});
      await moreDetails.click();
      const viewSnapshot = page.getByRole("button", {name: "Ver cierre"});
      await expect(viewSnapshot).toBeVisible();
      await viewSnapshot.click();
      await expect(page.locator(".snapshot-preview")).toBeVisible();
      await assertNoVisibleEuroLeak(page);
      await page.getByRole("button", {name: "Cerrar vista previa"}).click();
      await page.getByRole("button", {name: "Volver al resumen"}).click();
    }
  }

  await assertNoDocumentOverflow(page);
});

addClosureStep("core-chromium", "G6 Movimientos matriz pairwise global", async (page, testInfo) => {
  const states = globalPairwiseMatrix.transactions;
  const firstState = states[0];
  await page.setViewportSize({width: firstState.viewport.width, height: firstState.viewport.height});
  await setAppPreferences(page, firstState.theme, firstState.privacyMode);
  await openApp(page, "/?tab=transactions&q=Ocio%20directo%20E2E");

  for (const [index, state] of states.entries()) {
    if (index > 0) await page.setViewportSize({width: state.viewport.width, height: state.viewport.height});
    await expect(page.locator(".ui-statement-ledger__row")).toHaveCount(1);

    const frame = page.locator(".app-frame");
    await expect(frame).toHaveAttribute("data-theme", state.theme);
    await expect(frame).not.toHaveClass(/is-privacy-mode/);
    await expect(page.getByLabel(/Importe: -18,00/)).toBeVisible();

    await assertNoDocumentOverflow(page);
    await screenshotEvidence(page, testInfo, `${state.viewport.slug}-${state.theme}-normal-transactions.png`);
  }

});

addClosureStep("core-webkit", "G7 Revisión matriz pairwise Bank y CSV", async (page, testInfo) => {
  const state = globalPairwiseMatrix.review[0];
  await page.setViewportSize({width: state.viewport.width, height: state.viewport.height});
  await setAppPreferences(page, state.theme, state.privacyMode);
  await openApp(page, "/?tab=review");

  const frame = page.locator(".app-frame");
  await expect(frame).toHaveAttribute("data-theme", state.theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", state.theme);
  await expect(frame).toHaveClass(/is-privacy-mode/);

  const queue = page.getByRole("region", {name: "Movimientos por revisar"});
  const bankCards = queue.locator('[data-review-item^="bank:"]');
  const csvCards = queue.locator('[data-review-item^="csv:"]');
  await expect(bankCards).toHaveCount(2);
  await expect(csvCards).toHaveCount(2);
  const bankAmount = bankCards.first().locator("[data-review-inline-field=amount] .ui-money-amount");
  const csvAmount = csvCards.first().locator("[data-review-inline-field=amount] .ui-money-amount");
  await expect(bankAmount).toBeVisible();
  await expect(csvAmount).toBeVisible();

  for (const amount of [bankAmount, csvAmount]) {
    await expect(amount).toHaveText(/••••/);
    await expect(amount).toHaveAttribute("aria-label", "Importe oculto");
  }
  await assertNoVisibleEuroLeak(page);
  for (const card of [bankCards.first(), csvCards.first()]) {
    await card.getByRole("button", {name: /^Más detalles/}).click();
    await expect(card.locator(".review-card-expanded")).toBeVisible();
    await assertNoVisibleEuroLeak(page);
    await card.getByRole("button", {name: /^Cerrar detalles/}).click();
  }

  await assertNoDocumentOverflow(page);
  await screenshotEvidence(page, testInfo, `${state.viewport.slug}-${state.theme}-privacy-review.png`);

}, 120_000);

addClosureStep("core-chromium", "G8 Plan matriz pairwise global", async (page, testInfo) => {
  const fixtureState = {activeDate: ""};
  const state = globalPairwiseMatrix.planning[0];
  await page.setViewportSize({width: state.viewport.width, height: state.viewport.height});
  await setAppPreferences(page, state.theme, state.privacyMode);
  await installPlanningCalendarFixture(page, fixtureState);
  await openApp(page, "/?tab=planning");
  await waitForSection(page, "Plan");

  const frame = page.locator(".app-frame");
  await expect(frame).toHaveAttribute("data-theme", state.theme);
  await expect(frame).toHaveClass(/is-privacy-mode/);

  const occupiedDay = page.locator(`.planning-calendar-day[data-date="${fixtureState.activeDate}"]`);
  await expect(occupiedDay).toBeVisible();
  const emptyDay = page.locator(".planning-calendar-day:not(.outside-month):not(.has-amounts)").last();
  await expect(emptyDay).toBeVisible();
  await expect(occupiedDay).toHaveAttribute("aria-label", /1 movimiento confirmado/u);
  await expect(occupiedDay).not.toHaveAttribute("aria-label", /12,34/u);
  await assertNoVisibleEuroLeak(page);

  await occupiedDay.click();
  await expect(page.getByRole("heading", {name: /Detalle del/})).toBeVisible();
  await expect(page.locator(".planning-calendar-detail").getByText("Pago protegido E2E", {exact: true})).toBeVisible();
  await assertNoVisibleEuroLeak(page);
  await page.getByRole("button", {name: "Cerrar detalle", exact: true}).click();
  await emptyDay.scrollIntoViewIfNeeded();
  await emptyDay.focus();
  await waitForStableScroll(page);
  const emptyDayScrollBefore = await page.evaluate(() => window.scrollY);
  const emptyDayTopBefore = (await emptyDay.boundingBox())?.y;
  expect(emptyDayTopBefore).not.toBeUndefined();
  await page.keyboard.press("Enter");
  await expect(emptyDay).toHaveAttribute("aria-expanded", "true");
  await expect(emptyDay).toBeFocused();
  await expect(page.getByText("No hay movimientos registrados para este día.")).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(emptyDayScrollBefore);
  expect((await emptyDay.boundingBox())?.y).toBeCloseTo(emptyDayTopBefore!, 0);
  await waitForStableScroll(page);
  await expect(page.getByText("No hay movimientos registrados para este día.")).toBeVisible();
  expect(await page.evaluate(() => window.scrollY)).toBe(emptyDayScrollBefore);
  expect((await emptyDay.boundingBox())?.y).toBeCloseTo(emptyDayTopBefore!, 0);
  const closeEmptyDetail = page.locator(".planning-calendar-detail").getByRole("button", {name: "Cerrar detalle", exact: true});
  await closeEmptyDetail.focus();
  await page.keyboard.press("Enter");
  await expect(emptyDay).toHaveAttribute("aria-expanded", "false");
  await expect(emptyDay).toBeFocused();
  await expect(page.locator(".planning-calendar-detail")).toHaveCount(0);
  await waitForStableScroll(page);
  expect(await page.evaluate(() => window.scrollY)).toBe(emptyDayScrollBefore);
  expect((await emptyDay.boundingBox())?.y).toBeCloseTo(emptyDayTopBefore!, 0);

  await page.getByRole("link", {name: /Ahorro y metas/}).click();
  const savingsGoal = page.locator(".planning-savings-goal");
  await savingsGoal.getByRole("button", {name: "Editar objetivo de ahorro", exact: true}).click();
  await expect(page.getByLabel("Mínimo mensual")).toHaveCSS("-webkit-text-security", "disc");
  await savingsGoal.getByRole("button", {name: "Cerrar objetivo de ahorro", exact: true}).click();
  await openCreation(page, "Añadir al plan");
  await page.getByRole("button", {name: "Presupuesto", exact: true}).click();
  await expect(page.getByLabel("Límite")).toHaveCSS("-webkit-text-security", "disc");
  await assertNoVisibleEuroLeak(page);

  await assertNoDocumentOverflow(page);
  await screenshotEvidence(page, testInfo, `${state.viewport.slug}-${state.theme}-privacy-planning.png`);

}, 120_000);

addClosureStep("core-webkit", "G12-A Ajustes guarda tema y privacidad al volver a Plan", async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await setAppPreferences(page, "mineral", false);
  await openApp(page, settingsIndexPath);
  await waitForSection(page, "Ajustes");

  await page.getByRole("switch", {name: "Ocultar importes", exact: true}).click();
  await expect(page.locator(".app-frame")).toHaveClass(/is-privacy-mode/);
  await expect(page.getByRole("status")).toContainText("Preferencias guardadas en este dispositivo.");
  await page.getByRole("button", {name: "Basalt Oscuro", exact: true}).click();
  await expect(page.locator(".app-frame")).toHaveAttribute("data-theme", "basalt");
  await expect(page.locator("html")).toHaveAttribute("data-theme", "basalt");
  await expect(page.getByRole("status")).toContainText("Preferencias guardadas en este dispositivo.");
  expect(await page.evaluate(() => JSON.parse(window.localStorage.getItem("app.preferences.v1") || "null"))).toMatchObject({theme: "basalt", privacyMode: true});

  await navigateToTabFromShell(page, "Plan");
  await waitForSection(page, "Plan");
  await page.getByRole("link", {name: /Ahorro y metas/}).click();
  const savingsGoal = page.locator(".planning-savings-goal");
  await savingsGoal.getByRole("button", {name: "Editar objetivo de ahorro", exact: true}).click();
  await expect(page.getByLabel("Mínimo mensual")).toHaveCSS("-webkit-text-security", "disc");
  await assertNoVisibleEuroLeak(page);
});

addClosureStep("core-chromium", "G9 Cuentas matriz pairwise registry y detalle", async (page, testInfo) => {
  const state = globalPairwiseMatrix.accounts[0];
  await page.setViewportSize({width: state.viewport.width, height: state.viewport.height});
  await setAppPreferences(page, state.theme, state.privacyMode);
  await openApp(page, "/?tab=accounts");
  await waitForSection(page, "Cuentas");

  const frame = page.locator(".app-frame");
  await expect(frame).toHaveAttribute("data-theme", state.theme);
  await expect(frame).toHaveClass(/is-privacy-mode/);

  const registrySummary = page.getByLabel("Resumen de cuentas");
  await expect(registrySummary.locator('dd [aria-label="Importe oculto"]')).toBeVisible();
  await assertNoVisibleEuroLeak(page);

  await page.getByRole("button", {name: "Abrir detalle"}).first().click();
  await expect(page.locator(".account-detail-header h1")).toBeVisible();
  const detailSummary = page.locator(".account-detail-header .accounts-summary");
  await expect(detailSummary.locator("[aria-label]")).toHaveCount(4);
  await expect(page.locator(".account-detail-activity")).toBeVisible();
  await assertNoVisibleEuroLeak(page);

  await assertNoDocumentOverflow(page);
  await screenshotEvidence(page, testInfo, `${state.viewport.slug}-${state.theme}-privacy-accounts-detail.png`);
}, 120_000);

addClosureStep("core-webkit", "G10 Estadísticas pairwise matriz global", async (page, testInfo) => {
  const {viewport, theme, privacyMode} = globalPairwiseMatrix.statistics[0];
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await setAppPreferences(page, theme, privacyMode);
  await page.route("**/api/statistics/?period=12&basis=analytics", (route) => route.fulfill({
    path: fileURLToPath(new URL("./fixtures/statistics-screenshot-2026-11-03.json", import.meta.url)),
  }));
  await openApp(page, "/?tab=statistics");
  await waitForSection(page, "Estadísticas");
  await expect(page.locator(".stats-view")).toHaveAttribute("data-chart-engine", "svg");

  const frame = page.locator(".app-frame");
  await expect(frame).toHaveAttribute("data-theme", theme);
  await expect(page.locator("html")).toHaveAttribute("data-theme", theme);
  await expect(frame).toHaveClass(/is-privacy-mode/);
  await expect(page.locator(".stats-view")).toHaveCSS("--accent-strong", "#2f4d60");
  const monthlyChart = page.locator('.stats-trend-panel .svg-flow-shell[role="img"][tabindex="0"]');
  await expect(monthlyChart.locator(".svg-flow-chart")).toBeVisible();
  await expect(page.locator(".stats-share")).toHaveCount(0);
  await page.getByRole("button", {name: "Ver anillo"}).press("Enter");
  const donut = page.locator(".stats-overview .category-donut");
  await expect(donut).toHaveAttribute("data-interactive", "false");
  await expect(donut.locator(".donut-empty-ring")).toBeVisible();
  await expect(donut.locator("canvas, .donut-segment")).toHaveCount(0);
  await assertNoDocumentOverflow(page);

  const familyLinks = page.getByRole("navigation", {name: "Abrir movimientos por familia principal"}).getByRole("link");
  await expect(familyLinks).toHaveCount(3);
  await expect(familyLinks.first()).toBeVisible();
  const marker = familyLinks.first().locator("i");
  const markerColor = await marker.evaluate((element) => getComputedStyle(element).backgroundColor);
  await setMountedThemeThroughSettings(page, "basalt");
  await expect(page.locator(".stats-view")).toHaveCSS("--accent-strong", "#b3c5d0");
  await expect(frame).toHaveClass(/is-privacy-mode/);
  await expect(marker).toBeAttached();
  await expect(marker).not.toHaveCSS("background-color", markerColor);
  await setMountedThemeThroughSettings(page, "mineral");
  await expect(page.locator(".stats-view")).toHaveCSS("--accent-strong", "#2f4d60");
  await expect(frame).toHaveClass(/is-privacy-mode/);
  await expect(marker).toHaveCSS("background-color", markerColor);
  await toggleAmounts(page, false);
  await expect(frame).not.toHaveClass(/is-privacy-mode/);
  await expect(marker).toHaveCSS("background-color", markerColor);
  await expect(page.locator(".stats-view")).toContainText(/\d[\d.,\s]*€/u);
  await expect(donut).toHaveAttribute("data-interactive", "true");
  const segment = donut.locator(".donut-segment").first();
  await segment.press("Enter");
  await expect(segment).toBeFocused();
  await expect(segment).toHaveAttribute("aria-pressed", "true");
  await expect(donut.getByRole("link", {name: /Ver movimientos/})).toHaveAttribute("href", (await familyLinks.first().getAttribute("href"))!);
  await toggleAmounts(page, true);
  await expect(frame).toHaveClass(/is-privacy-mode/);
  await assertNoVisibleEuroLeak(page);

  await monthlyChart.focus();
  await page.keyboard.press("ArrowRight");
  await expect(page.locator(".stats-trend-panel .chart-inspector")).toBeVisible();
  await assertNoVisibleEuroLeak(page);

  await expect(donut).toHaveAttribute("data-interactive", "false");
  await expect(donut.locator("canvas, .donut-segment")).toHaveCount(0);
  await assertNoVisibleEuroLeak(page);

  await expect(page.locator(".stats-category-panel")).toBeVisible();
  await expect(page.locator(".stats-money-map")).toHaveCount(0);

  const tableTrigger = page.getByRole("button", {name: "Tabla mensual completa"});
  await tableTrigger.press("Enter");
  await expect(page.getByRole("table", {name: "Datos de evolución mensual"})).toBeVisible();
  await assertNoVisibleEuroLeak(page);

  await page.keyboard.press("Escape");
  await expect(tableTrigger).toBeFocused();
  const categoryTrigger = page.getByRole("button", {name: /Desglose de gastos/});
  await categoryTrigger.press("Enter");
  await expect(page.getByRole("table", {name: "Distribución del periodo por familias principales"})).toBeVisible();
  await assertNoVisibleEuroLeak(page);

  await page.keyboard.press("Escape");
  await expect(categoryTrigger).toBeFocused();
  await page.getByRole("button", {name: /Análisis de gastos/}).press("Enter");
  await expect(page.getByRole("table", {name: "Gasto neto de cada familia por mes"})).toBeVisible();
  const matrixScroller = page.locator(".stats-matrix-scroll");
  const matrixGeometry = await matrixScroller.evaluate((element) => ({
    right: element.getBoundingClientRect().right,
    clientWidth: element.clientWidth,
    scrollWidth: element.scrollWidth,
  }));
  expect(matrixGeometry.right).toBeLessThanOrEqual(viewport.width + 1);
  expect(matrixGeometry.scrollWidth).toBeLessThanOrEqual(matrixGeometry.clientWidth);
  await assertNoVisibleEuroLeak(page);
  await screenshotEvidence(page, testInfo, `${viewport.slug}-${theme}-privacy-statistics.png`);

}, 180_000);

addClosureStep("core-webkit", "G11 Reglas de categoría conserva privacidad y foco en móvil", async (page) => {
  const viewport = viewports[1];
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await page.emulateMedia({reducedMotion: "reduce"});
  await page.route("**/api/category-rules/", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({rules: [{
      ...automationRule(),
      description: "Regla protegida E2E",
      amount_min: 12.34,
      amount_max: 45.67,
    }]}),
  }));
  await page.route("**/api/category-rules/conflicts/", (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify({conflicts: []}),
  }));

  for (const {theme, privacyMode} of [{theme: "mineral", privacyMode: false}, {theme: "basalt", privacyMode: true}] as const) {
    await setAppPreferences(page, theme, privacyMode);
    await openApp(page, settingsRulesPath);
    await waitForSection(page, "Ajustes");
    const frame = page.locator(".app-frame");
    await expect(frame).toHaveAttribute("data-theme", theme);
    if (privacyMode) await expect(frame).toHaveClass(/is-privacy-mode/);
    else await expect(frame).not.toHaveClass(/is-privacy-mode/);

    const ruleRow = page.locator(".list-card").filter({hasText: "Regla protegida E2E"});
    await expect(ruleRow).toBeVisible();
    if (privacyMode) {
      await expect(ruleRow).not.toContainText(/12,34|45,67/u);
      await assertNoVisibleEuroLeak(page);
    } else await expect(ruleRow).toContainText(/12,34.*€.*45,67.*€/u);

    const editRule = ruleRow.getByRole("button", {name: "Editar", exact: true});
    await editRule.scrollIntoViewIfNeeded();
    await editRule.focus();
    await waitForStableScroll(page);
    await editRule.press("Enter");
    const editRulePanel = page.getByRole("dialog", {name: "Editar regla"});
    await expect(editRulePanel.getByLabel("Texto a reconocer")).toBeVisible();
    await expect(editRulePanel.getByLabel("Texto a reconocer")).toBeFocused();
    const fieldBox = await editRulePanel.getByLabel("Texto a reconocer").boundingBox();
    expect(fieldBox).not.toBeNull();
    expect(fieldBox!.y).toBeGreaterThanOrEqual(0);
    expect(fieldBox!.y + fieldBox!.height).toBeLessThanOrEqual(viewport.height);
    await page.keyboard.press("Escape");
    await expect(editRule).toBeFocused();
    await assertNoDocumentOverflow(page);
  }

  await page.locator(".app-frame").evaluate((frame) => {
    const element = frame as HTMLElement;
    element.style.setProperty("--accent", "rgb(21, 91, 143)");
    element.style.setProperty("--surface", "rgb(231, 233, 235)");
    element.style.setProperty("--ui-page-title-size", "33px");
    element.style.setProperty("--ui-radius-surface", "19px");
  });
  await expect(page.locator(".panel").first()).toHaveCSS("background-color", "rgb(231, 233, 235)");
  await expect(page.locator(".panel").first()).toHaveCSS("border-radius", "19px");
  await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toHaveCSS("font-size", "33px");
  await page.getByRole("button", {name: "Nueva regla", exact: true}).click();
  await expect(page.getByRole("dialog", {name: "Nueva regla"}).getByRole("button", {name: "Guardar regla"}))
    .toHaveCSS("background-color", "rgb(21, 91, 143)");
  await page.keyboard.press("Escape");
});

addClosureStep("core-webkit", "G12-C2 Ajustes móvil conserva el ancla al vaciar búsqueda", async (page) => {
  const viewport = viewports[1];
  await page.setViewportSize({width: viewport.width, height: viewport.height});
  await installCategoryCatalogFixture(page);
  await setAppPreferences(page, "mineral", false);
  await openApp(page, settingsCategoriesPath);
  await waitForSection(page, "Ajustes");

  const tree = page.getByRole("region", {name: "Árbol de categorías"});
  const search = page.getByRole("textbox", {name: "Buscar categorías"});
  await search.fill("Comida");
  await expect(tree.locator(".catalog-row")).toHaveCount(2);
  await search.focus();
  const searchDocumentTop = await search.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
  const scrollLimit = await page.evaluate(() => document.documentElement.scrollHeight - innerHeight);
  await page.evaluate((target) => window.scrollTo(0, target), Math.min(Math.max(0, searchDocumentTop - 120), scrollLimit));
  const scrollBeforeEmpty = await page.evaluate(() => window.scrollY);
  const searchTopBeforeEmpty = (await search.boundingBox())?.y;
  expect(scrollBeforeEmpty).toBeGreaterThan(0);
  expect(searchTopBeforeEmpty).not.toBeUndefined();

  await search.fill("No existe");
  await expect(tree).toContainText("No hay categorías para este filtro.");
  await expect(tree.locator(".catalog-row")).toHaveCount(0);
  await expect(search).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBeforeEmpty);
  expect((await search.boundingBox())?.y).toBeCloseTo(searchTopBeforeEmpty!, 0);
  await assertNoDocumentOverflow(page);
});

for (const viewport of viewports) {
  const scope: ClosureScope = assignedBrowser(viewport) === "@chromium-only" ? "core-chromium" : "core-webkit";
  addClosureStep(scope, `U6 offline conserva lectura y foco de la shell en ${viewport.slug}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await setAppPreferences(page, "mineral", false);

    await openApp(page, offlineSmokeSection.path);
    await waitForSection(page, offlineSmokeSection.heading);
    await page.waitForLoadState("networkidle");
    const main = page.locator("#main-content");
    const heading = page.locator(".app-header").getByRole("heading", {name: offlineSmokeSection.heading, exact: true}).first();
    await expect(heading).toBeVisible();
    await main.evaluate((element) => (element as HTMLElement).focus({preventScroll: true}));
    await page.evaluate(() => window.scrollTo(0, Math.min(120, document.documentElement.scrollHeight - innerHeight)));
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const headingTopBefore = (await heading.boundingBox())?.y;
    expect(headingTopBefore).not.toBeUndefined();

    await page.context().setOffline(true);
    await expect(page.getByRole("status", {name: /Sin conexión/}).first()).toBeVisible();
    await expect(heading).toBeVisible();
    await expect(main).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);
    await assertNoDocumentOverflow(page);

    await page.context().setOffline(false);
    await expect(page.getByRole("status", {name: /Sin conexión/})).toHaveCount(0);
    await expect(main).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);

  });
}

async function openStableTransactions(page: Page) {
  await openApp(page, transactionsSection.path);
  await waitForSection(page, transactionsSection.heading);
  const main = page.locator("#main-content");
  const heading = page.locator(".app-header").getByRole("heading", {name: transactionsSection.heading, exact: true}).first();
  await expect(heading).toBeVisible();
  await main.evaluate((element) => (element as HTMLElement).focus({preventScroll: true}));
  await expectStableVerticalPosition(heading);
  const scrollBefore = await page.evaluate(() => window.scrollY);
  const headingTopBefore = (await heading.boundingBox())?.y;
  expect(headingTopBefore).toBeDefined();
  return {main, heading, scrollBefore, headingTopBefore};
}

for (const reducedMotion of [false, true] as const) {
  const scope: ClosureScope = reducedMotion ? "core-webkit" : "core-chromium";
  addClosureStep(scope, `U6 fallo de actualización al reconectar conserva la lectura ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: 390, height: 844});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await setAppPreferences(page, "mineral", false);
    const {main, heading, scrollBefore, headingTopBefore} = await openStableTransactions(page);
    let refreshAttempts = 0;
    const {promise: refreshGate, resolve: releaseRefresh} = Promise.withResolvers<void>();
    const {promise: refreshStarted, resolve: markRefreshStarted} = Promise.withResolvers<void>();
    await page.route("**/api/bootstrap/", async (route) => {
      refreshAttempts += 1;
      if (refreshAttempts > 1) {
        await route.continue();
        return;
      }
      markRefreshStarted();
      await refreshGate;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Servidor temporalmente indisponible."})});
    });

    try {
      await notifyOnline(page);
      await refreshStarted;
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);
      await expect(main).toBeFocused();

      releaseRefresh();
      const offlineStatus = page.locator(".app-offline-indicator:visible, .rail-offline-indicator:visible");
      await expect(offlineStatus).toBeVisible();
      await expect(offlineStatus).toContainText("Sin conexión");
      await expect(offlineStatus).toHaveAttribute("aria-label", /Mostrando datos guardados del/);
      expect(Math.abs((await heading.boundingBox())!.y - headingTopBefore!)).toBeLessThanOrEqual(2);
      expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
      await expect(main).toBeFocused();
      await expect(page.locator("#main-content > .message.error")).toHaveCount(0);
      await expect(page.locator(".app-refresh-error-indicator")).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);

      await notifyOnline(page);
      await expect.poll(() => refreshAttempts).toBe(2);
      await expect(page.locator(".app-offline-indicator, .rail-offline-indicator")).toHaveCount(0);
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);
      await expect(main).toBeFocused();
    } finally {
      releaseRefresh();
    }
  });
}

const motionStates = viewports.flatMap((viewport) => [false, true].map((reducedMotion) => {
  const chromium = assignedBrowser(viewport, reducedMotion) === "@chromium-only";
  return {
    viewport, reducedMotion,
    coreScope: chromium ? "core-chromium" : "core-webkit",
    settingsScope: chromium ? "settings-webkit" : "settings-chromium",
  } as const;
}));

for (const {viewport, reducedMotion, coreScope: scope} of motionStates) {
  addClosureStep(scope, `U6 fallback 5xx conserva la vista ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await setAppPreferences(page, "mineral", false);
    let failNextRefresh = false;
    await page.route("**/api/bootstrap/", async (route) => {
      if (!failNextRefresh) {
        await route.continue();
        return;
      }
      failNextRefresh = false;
      await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Servidor temporalmente indisponible."})});
    });

    // Only a failed 5xx refresh should announce use of a saved copy here.
    const section = transactionsSection;
    await openApp(page, section.path);
    await waitForSection(page, section.heading);
    await page.waitForLoadState("networkidle");
    const main = page.locator("#main-content");
    const heading = page.locator(".app-header").getByRole("heading", {name: section.heading, exact: true}).first();
    await expect(heading).toBeVisible();
    await main.evaluate((element) => (element as HTMLElement).focus({preventScroll: true}));
    await page.evaluate(() => window.scrollTo(0, 0));
    await waitForStableScroll(page);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const headingTopBefore = (await heading.boundingBox())?.y;
    failNextRefresh = true;

    await notifyOnline(page);
    await expect.poll(() => failNextRefresh).toBe(false);
    const saved = page.getByRole("status", {name: /El servidor no respondió correctamente\. Mostrando datos guardados del/});
    await expect(saved).toBeVisible();
    await expect(saved).toContainText("Sin conexión");
    expect(Math.abs((await heading.boundingBox())!.y - headingTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(main).toBeFocused();
    await expect(page.locator("#main-content > .message.error")).toHaveCount(0);
    await assertNoDocumentOverflow(page);

  }, 120_000);
}

for (const {viewport, reducedMotion, coreScope: scope} of motionStates) {
  addClosureStep(scope, `U6 aviso PWA conserva lectura y foco ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installPwaUpdateFixture(page);
    await setAppPreferences(page, "mineral", false);
    const {main, heading, scrollBefore, headingTopBefore} = await openStableTransactions(page);

    await page.evaluate(() => (window as Window & {__triggerPwaUpdate?: () => void}).__triggerPwaUpdate?.());
    const updateStatus = page.getByRole("status").filter({hasText: "Hay una actualización disponible. Puedes aplicarla ahora."});
    await expect(updateStatus).toHaveText("Hay una actualización disponible. Puedes aplicarla ahora.");
    const apply = page.getByRole("button", {name: "Actualizar aplicación", exact: true});
    await expect(page.locator(".app-update-banner")).toHaveCount(0);
    if (viewport.slug.startsWith("mobile")) {
      const contextLabel = page.locator(".app-header-context-label");
      expect(await contextLabel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    }
    expect(Math.abs((await heading.boundingBox())!.y - headingTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(main).toBeFocused();
    await assertNoDocumentOverflow(page);

    if (viewport.width < 1024) {
      await expect(apply).toHaveCount(0);
      const more = page.getByRole("button", {name: "Más", exact: true});
      await expect(more).toHaveAccessibleDescription("Hay una actualización disponible. Puedes aplicarla ahora.");
      await more.click();
    }
    await expect(apply).toBeEnabled();
    await apply.evaluate((button) => (button as HTMLButtonElement).focus({preventScroll: true}));
    await expect(apply).toBeFocused();
    await apply.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as Window & {__pwaUpdateMessages?: unknown[]}).__pwaUpdateMessages)).toEqual([{type: "SKIP_WAITING"}]);
    const applying = page.getByRole("button", {name: "Actualizando aplicación", exact: true});
    await expectBusyButtonFocused(applying);
    await expect(page.getByRole("status").filter({hasText: "Aplicando la actualización."})).toHaveText("Aplicando la actualización.");
    await applying.press("Enter");
    await expect.poll(() => page.evaluate(() => (window as Window & {__pwaUpdateMessages?: unknown[]}).__pwaUpdateMessages)).toEqual([{type: "SKIP_WAITING"}]);
    expect((await heading.boundingBox())?.y).toBeCloseTo(headingTopBefore!, 0);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await expect(applying).toBeFocused();
  });
}

for (const {viewport, reducedMotion, coreScope: scope} of motionStates) {
  addClosureStep(scope, `U6 borrador bloquea la aplicación PWA sin mover la vista ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installPwaUpdateFixture(page);
    await setAppPreferences(page, "mineral", false);
    await openApp(page, "/?tab=transactions");
    await waitForSection(page, "Movimientos");
    const heading = page.locator(".app-header").getByRole("heading", {name: "Movimientos", exact: true}).first();
    await openCreation(page, "Añadir movimiento");
    const concept = page.locator(".composer-panel").first().locator("form").getByLabel("Concepto");
    await concept.fill("Borrador pendiente de guardar");
    await expect(concept).toBeFocused();
    await expectStableVerticalPosition(heading);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const headingTopBefore = (await heading.boundingBox())?.y;

    await page.evaluate(() => (window as Window & {__triggerPwaUpdate?: () => void}).__triggerPwaUpdate?.());
    const hint = "Guarda o descarta tus cambios antes de actualizar.";
    const notice = "Hay una actualización disponible. " + hint;
    await expect(page.getByRole("status").filter({hasText: hint})).toHaveText(notice);
    const updateAction = page.getByRole("button", {name: "Actualizar aplicación no disponible mientras haya cambios sin guardar"});
    if (viewport.width < 1024) {
      // The modal editor covers navigation. Never open another sheet over it.
      await expect(updateAction).toHaveCount(0);
      await expect(page.locator(".bottom-nav [aria-haspopup]")).toHaveAccessibleDescription(notice);
    } else {
      await expect(updateAction).toBeDisabled();
      await expect(updateAction).toHaveAttribute("title", notice);
      await expect(updateAction.getByText(hint)).toBeVisible();
    }
    expect(await page.evaluate(() => (window as Window & {__pwaUpdateMessages?: unknown[]}).__pwaUpdateMessages)).toEqual([]);
    expect(Math.abs((await heading.boundingBox())!.y - headingTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(concept).toBeFocused();
    await expect(page.locator(".app-update-banner")).toHaveCount(0);
  });
}

for (const {viewport, reducedMotion, coreScope: scope} of motionStates) {
  addClosureStep(scope, `U6 error global conserva lectura en Movimientos ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await setAppPreferences(page, "mineral", false);

    const section = transactionsSection;
    await openApp(page, section.path);
    await waitForSection(page, section.heading);
    await page.waitForLoadState("networkidle");
    const main = page.locator("#main-content");
    const heading = page.locator(".app-header").getByRole("heading", {name: section.heading, exact: true}).first();
    await expect(heading).toBeVisible();
    await main.evaluate((element) => (element as HTMLElement).focus({preventScroll: true}));
    await page.evaluate(() => window.scrollTo(0, Math.min(120, Math.max(0, document.documentElement.scrollHeight - innerHeight))));
    await waitForStableScroll(page);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const headingTopBefore = (await heading.boundingBox())?.y;
    const errorMessage = "Error global de lectura E2E.";

    await page.evaluate((message) => {
      const event = new Event("unhandledrejection", {bubbles: false, cancelable: true});
      Object.defineProperty(event, "reason", {value: new Error(message)});
      window.dispatchEvent(event);
    }, errorMessage);

    const error = page.locator("#main-content > .message.error, .app-global-error-indicator");
    await expect(error).toHaveCount(1);
    await expect(error).toContainText(errorMessage);
    await expect(page.locator(".app-global-error-indicator")).toHaveAttribute("aria-label", errorMessage);
    expect(Math.abs((await heading.boundingBox())!.y - headingTopBefore!)).toBeLessThanOrEqual(2);
    expect(Math.abs((await page.evaluate(() => window.scrollY)) - scrollBefore)).toBeLessThanOrEqual(2);
    await expect(main).toBeFocused();
    await expect(page.locator("#main-content > .message.error")).toHaveCount(0);
    await assertNoDocumentOverflow(page);

  }, 120_000);
}

async function startHeightSamples(page: Page, selector: string, reducedMotion: boolean, phase: "entry" | "applied" | "undo") {
  const frames = phase === "entry" ? 24 : 20;
  const samples = await page.evaluateHandle(({selector, frames}) => {
    const heights: Array<number | null> = [];
    const start = () => {
      const element = document.querySelector(selector);
      if (!element) return;
      observer.disconnect();
      const sample = () => {
        heights.push(element.isConnected ? element.getBoundingClientRect().height : null);
        if (heights.length < frames) requestAnimationFrame(sample);
      };
      requestAnimationFrame(sample);
    };
    const observer = new MutationObserver(start);
    observer.observe(document.body, {childList: true, subtree: true});
    start();
    return heights;
  }, {selector, frames});

  return async () => {
    await page.waitForFunction(({samples, frames}) => samples.length === frames, {samples, frames});
    const heights = (await samples.jsonValue()).filter((height) => height !== null);
    if (phase === "entry") expect(heights).toHaveLength(frames);
    if (phase === "undo" && reducedMotion && !heights.length) return;
    expect(heights.length).toBeGreaterThan(0);
    const min = Math.min(...heights);
    const max = Math.max(...heights);
    if (!reducedMotion) expect(max - min).toBeGreaterThan(10);
    else if (phase === "entry") expect(max - min).toBeLessThan(1);
    expect(heights.some((height) => height > min + 1 && height < max - 1), selector).toBe(!reducedMotion);
  };
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-B Ajustes ${viewport.slug} perfiles CSV ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    const fixtureState: {profileCreated?: boolean} = {profileCreated: false};
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installSettingsImportsFixture(page, fixtureState);
    const profileCreateFixture = await installSettingsProfileCreateFixture(page, fixtureState);
    await setAppPreferences(page, "mineral", false);
    await openApp(page, settingsImportsPath);
    await waitForSection(page, "Ajustes");

    const csvPanel = page.locator(".settings-import-profiles");
    await expect(csvPanel.getByText("Guarda un formato para cada tipo de extracto.")).toBeVisible();
    await expect(csvPanel.getByRole("button", {name: "Importar CSV en Revisión"})).toHaveCount(0);
    const newProfile = csvPanel.getByRole("button", {name: "Nuevo perfil"});
    await newProfile.click();
    await expect(csvPanel.getByLabel("Nombre")).toBeVisible();
    await expect(csvPanel.getByLabel("Nombre")).toHaveAttribute("required", "");
    await expect(csvPanel.getByRole("button", {name: "Guardar perfil"})).toBeDisabled();
    const profileNameInput = csvPanel.getByLabel("Nombre");
    await profileNameInput.click();
    await profileNameInput.pressSequentially("Perfil creado E2E");
    await expect(csvPanel.getByLabel("Nombre")).toHaveValue("Perfil creado E2E");
    const saveProfile = csvPanel.locator("form button[type=submit]");
    await expect(saveProfile).toBeEnabled();
    await saveProfile.scrollIntoViewIfNeeded();
    await saveProfile.focus();
    const profileScroll = await page.evaluate(() => window.scrollY);
    const profileSaveTop = (await saveProfile.boundingBox())?.y;
    await saveProfile.press("Enter");
    await profileCreateFixture.firstRequestArrived;
    await expect(csvPanel.locator("form")).toHaveAttribute("aria-busy", "true");
    await expectBusyButtonFocused(saveProfile);
    await expect(csvPanel.getByLabel("Nombre")).toBeDisabled();
    expect(await page.evaluate(() => window.scrollY)).toBe(profileScroll);
    expect((await saveProfile.boundingBox())?.y).toBeCloseTo(profileSaveTop!, 0);
    await csvPanel.locator("form").evaluate(submitAgain);
    expect(profileCreateFixture.requests).toHaveLength(1);
    profileCreateFixture.releaseFirstResponse();
    await expect(page.getByRole("alert")).toContainText("Ya existe un perfil con ese nombre.");
    await expect(csvPanel.getByLabel("Nombre")).toHaveValue("Perfil creado E2E");
    await expect(csvPanel.locator(".csv-profile-list .list-card")).toHaveCount(0);
    await expect(saveProfile).toBeEnabled();
    await expect(saveProfile).toBeFocused();
    const finishProfileMotionSamples = await startHeightSamples(page, ".csv-profile-entry-motion", reducedMotion, "entry");
    await saveProfile.click();
    await expect(page.getByRole("status")).toContainText("Perfil CSV creado.");
    const createdProfile = csvPanel.getByRole("group", {name: "Perfil Perfil creado E2E"});
    await expect(createdProfile).toBeFocused();
    await expect(createdProfile).toBeInViewport();
    await finishProfileMotionSamples();
    await expect(createdProfile).toBeFocused();
    await expect(createdProfile).toBeInViewport();
    await expect(csvPanel.getByRole("dialog")).toHaveCount(0);
    await expect(csvPanel.getByText("1 perfil guardado")).toBeVisible();
    await csvPanel.getByRole("button", {name: "Nuevo perfil"}).click();
    await expect(csvPanel.getByLabel("Nombre")).toHaveValue("");
    await expect(csvPanel.getByRole("button", {name: "Guardar perfil"})).toBeDisabled();
    await page.keyboard.press("Escape");
    await expect(csvPanel.getByText("Perfil creado E2E")).toBeVisible();
    expect(profileCreateFixture.requests).toHaveLength(2);
    for (const request of profileCreateFixture.requests) {
      expect(request.contentType).toContain("application/json");
      expect(JSON.parse(request.body)).toMatchObject({name: "Perfil creado E2E", delimiter: ",", date_column: "date", description_column: "description", amount_column: "amount"});
    }

    await openApp(page, settingsImportsPath);
    await waitForSection(page, "Ajustes");
    const populatedPanel = page.locator(".settings-import-profiles");
    await expect(populatedPanel.getByText("1 perfil guardado")).toBeVisible();
    await expect(populatedPanel.getByRole("button", {name: "Nuevo perfil"})).toBeVisible();
    await expect(populatedPanel.getByText("Perfil creado E2E")).toBeVisible();
    await assertNoDocumentOverflow(page);
    const openImporter = populatedPanel.getByRole("button", {name: "Importar CSV en Revisión", exact: true});
    await openImporter.click();
    await expect(page).toHaveURL(/[?&]tab=review(?:&|$)/);
    const importer = page.getByRole("dialog", {name: "Importar CSV", exact: true});
    await expect(importer.locator('input[type="file"]')).toBeFocused();
    await expect(importer.locator('select[name="profile"]')).toHaveValue(String(csvProfile.id));
    await page.goBack();
    await expect(openImporter).toBeFocused();
    await expect(openImporter).toBeInViewport({ratio: 1});
    await page.goForward();
    await importer.getByRole("button", {name: "Gestionar perfiles CSV"}).press("Enter");
    await expect(newProfile).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(openImporter).toBeFocused();
    await page.goBack();
    await expect(importer.locator('input[type="file"]')).toBeFocused();
    await page.keyboard.press("Escape");
    const reviewMenu = page.getByRole("button", {name: "Más opciones de revisión"});
    await expect(reviewMenu).toBeFocused();
    await page.goForward();
    await expect(openImporter).toBeFocused();
    await page.goBack();
    await expect(reviewMenu).toBeFocused();
    await expect(importer).toBeHidden();
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-C4 Ajustes ${viewport.slug} preview de desactivación conserva foco ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installCategoryCatalogFixture(page);
    await setAppPreferences(page, "mineral", false);
    const {promise: previewGate, resolve: releasePreview} = Promise.withResolvers<void>();
    const {promise: previewStarted, resolve: markPreviewStarted} = Promise.withResolvers<void>();
    let previewRequests = 0;
    await page.route("**/api/categories/*/preview-deactivate/", async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(new URL(route.request().url()).pathname).toBe("/api/categories/9041/preview-deactivate/");
      previewRequests += 1;
      if (previewRequests === 1) {
        await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Preview rechazado por fixture."})});
        return;
      }
      markPreviewStarted();
      await previewGate;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, impact: {transactions: 1, budgets: 0, rules: 0, imports: 0}})});
    });

    try {
      await openApp(page, settingsCategoriesPath);
      await waitForSection(page, "Ajustes");
      const tree = page.getByRole("region", {name: "Árbol de categorías"});
      await expect(tree.locator(".catalog-row")).toHaveCount(4);
      const previewRow = tree.locator('.catalog-row[data-category-id="9041"]');
      const actionTrigger = previewRow.getByRole("button", {name: "Acciones de Comida"});
      await expect(actionTrigger).toBeVisible();
      await actionTrigger.click();
      const previewButton = previewRow.getByRole("button", {name: /^(Desactivar|Calculando impacto)$/});
      await expect(previewButton).toBeVisible();
      await previewButton.scrollIntoViewIfNeeded();
      await previewButton.focus();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await previewButton.press("Enter");
      await expect(previewRow.getByRole("alert")).toHaveText("No se pudo calcular el impacto de la desactivación.");
      await expect(actionTrigger).toBeFocused();
      await expect(actionTrigger).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      await actionTrigger.press("Enter");
      await expect(previewButton).toBeVisible();
      await previewButton.focus();
      await previewButton.press("Enter");
      await previewStarted;
      expect(previewRequests).toBe(2);
      await expect(previewButton).toHaveAccessibleName("Calculando impacto");
      await expectBusyButtonFocused(previewButton);
      await expect(previewButton).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

      releasePreview();
      await expect(previewRow.getByText("¿Desactivar «Comida»?", {exact: true})).toBeVisible();
      await expect(actionTrigger).toBeFocused();
      await expect(actionTrigger).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    } finally {
      releasePreview();
    }
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-C5 Ajustes ${viewport.slug} confirmación de desactivación conserva foco ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installCategoryCatalogFixture(page);
    await setAppPreferences(page, "mineral", false);
    const {promise: deactivationGate, resolve: releaseDeactivation} = Promise.withResolvers<void>();
    const {promise: deactivationStarted, resolve: markDeactivationStarted} = Promise.withResolvers<void>();
    let deactivationRequests = 0;
    await page.route("**/api/categories/*/preview-deactivate/", async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(new URL(route.request().url()).pathname).toBe("/api/categories/9041/preview-deactivate/");
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, impact: {transactions: 1, budgets: 0, rules: 0, imports: 0}})});
    });
    await page.route("**/api/categories/*/deactivate/", async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(new URL(route.request().url()).pathname).toBe("/api/categories/9041/deactivate/");
      deactivationRequests += 1;
      if (deactivationRequests === 1) {
        await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Desactivación rechazada por fixture."})});
        return;
      }
      markDeactivationStarted();
      await deactivationGate;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, category: {id: 9041, name: "Comida", display_name: "Comida", kind: "expense", color: "#ff9500", icon: "", active: false, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false, transaction_count: 4, child_count: 1}})});
    });

    try {
      await openApp(page, settingsCategoriesPath);
      await waitForSection(page, "Ajustes");
      const tree = page.getByRole("region", {name: "Árbol de categorías"});
      const categoryRow = tree.locator('.catalog-row[data-category-id="9041"]');
      await categoryRow.getByRole("button", {name: "Acciones de Comida"}).click();
      const previewButton = categoryRow.getByRole("button", {name: "Desactivar", exact: true});
      await previewButton.click();
      await expect(categoryRow.getByText("¿Desactivar «Comida»?", {exact: true})).toBeVisible();
      const confirmButton = page.getByRole("button", {name: "Confirmar desactivación"});
      await confirmButton.scrollIntoViewIfNeeded();
      await confirmButton.focus();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      await confirmButton.press("Enter");
      const confirmation = page.locator(".inline-confirm");
      await expect(confirmation.getByRole("alert")).toHaveText("No se pudo desactivar la categoría. La confirmación sigue disponible.");
      await expect(confirmButton).toBeFocused();
      await expect(confirmButton).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      await confirmButton.press("Enter");
      await deactivationStarted;
      expect(deactivationRequests).toBe(2);
      const pendingConfirm = page.getByRole("button", {name: "Desactivando…"});
      await expectBusyButtonFocused(pendingConfirm);
      await expect(pendingConfirm).toBeInViewport();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      await pendingConfirm.press("Enter");
      expect(deactivationRequests).toBe(2);

      releaseDeactivation();
      await expect(tree).toBeFocused();
      await expect(tree).toBeInViewport();
      await expect(tree.getByRole("status")).toHaveText("Categoría desactivada; el histórico se conserva.");
    } finally {
      releaseDeactivation();
    }
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-C6 Ajustes ${viewport.slug} favorita y mantenimiento conservan foco al reintentar ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    const {categories} = await installCategoryCatalogFixture(page);
    const food = categories.find((item) => item.id === 9041)!;
    await setAppPreferences(page, "mineral", false);
    const categoryRow = page.locator('.catalog-row[data-category-id="9041"]');
    const {promise: favoriteGate, resolve: releaseFavorite} = Promise.withResolvers<void>();
    const {promise: favoriteStarted, resolve: markFavoriteStarted} = Promise.withResolvers<void>();
    let favoriteRequests = 0;
    const {promise: duplicatesGate, resolve: releaseDuplicates} = Promise.withResolvers<void>();
    const {promise: duplicatesStarted, resolve: markDuplicatesStarted} = Promise.withResolvers<void>();
    let duplicateRequests = 0;
    await page.route("**/api/categories/9041/", async (route) => {
      expect(route.request().method()).toBe("PATCH");
      expect(route.request().postDataJSON()).toMatchObject({is_favorite: true});
      favoriteRequests += 1;
      if (favoriteRequests === 1) {
        markFavoriteStarted();
        await favoriteGate;
        await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Favorito rechazado por fixture."})});
        return;
      }
      food.is_favorite = true;
      await route.fulfill({json: {ok: true, category: food}});
    });
    await page.route("**/api/categories/duplicates/", async (route) => {
      duplicateRequests += 1;
      if (duplicateRequests === 1) {
        markDuplicatesStarted();
        await duplicatesGate;
        await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Duplicados no disponibles en fixture."})});
        return;
      }
      await route.fulfill({json: {groups: []}});
    });

    try {
      await openApp(page, settingsCategoriesPath);
      await waitForSection(page, "Ajustes");
      const favoriteButton = page.getByRole("button", {name: "Marcar Comida como favorita"});
      await favoriteButton.scrollIntoViewIfNeeded();
      await favoriteButton.focus();
      const favoriteScroll = await page.evaluate(() => window.scrollY);
      const favoriteTop = (await favoriteButton.boundingBox())?.y;
      await favoriteButton.click();
      await favoriteStarted;
      await expectBusyButtonFocused(favoriteButton);
      expect(await page.evaluate(() => window.scrollY)).toBe(favoriteScroll);
      expect((await favoriteButton.boundingBox())?.y).toBeCloseTo(favoriteTop!, 0);
      await favoriteButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
      expect(favoriteRequests).toBe(1);
      const positions = await page.evaluateHandle(() => {
        const samples: number[] = [];
        const followingRow = document.querySelectorAll(".catalog-row")[2];
        let frame = 0;
        const sample = () => {
          if (followingRow?.isConnected) samples.push(followingRow.getBoundingClientRect().top + window.scrollY);
          if (frame++ < 23) requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
        return samples;
      });
      releaseFavorite();
      const favoriteError = categoryRow.getByRole("alert");
      await expect(favoriteError).toHaveText("No se pudo actualizar la categoría favorita.");
      await expect(favoriteButton).toBeFocused();
      expect(await favoriteError.evaluate((node) => node.closest(".catalog-row") !== null)).toBe(true);
      expect(await page.evaluate(() => window.scrollY)).toBe(favoriteScroll);
      expect((await favoriteButton.boundingBox())?.y).toBeCloseTo(favoriteTop!, 0);
      await page.waitForFunction((samples) => samples.length === 24, positions);
      const feedbackPositions = await positions.jsonValue();
      const firstPosition = feedbackPositions[0];
      const finalPosition = feedbackPositions[feedbackPositions.length - 1];
      const hasIntermediateMovement = feedbackPositions.some((position) => Math.abs(position - firstPosition) > 1 && Math.abs(position - finalPosition) > 1);
      expect(hasIntermediateMovement).toBe(!reducedMotion);

      const refreshed = page.waitForResponse("**/api/bootstrap/");
      await favoriteButton.click();
      expect((await refreshed).ok()).toBe(true);
      expect(favoriteRequests).toBe(2);
      await expect(categoryRow.getByRole("status")).toHaveText("Categoría marcada como favorita.");
      await expect(categoryRow.getByRole("button", {name: "Quitar Comida de favoritas"})).toBeFocused();

      const duplicatesButton = page.getByRole("button", {name: "Detectar duplicados"});
      const unusedButton = page.getByRole("button", {name: "Revisar sin uso"});
      let unusedRequests = 0;
      page.on("request", (request) => {
        if (new URL(request.url()).pathname === "/api/categories/unused/") unusedRequests += 1;
      });
      await duplicatesButton.scrollIntoViewIfNeeded();
      await duplicatesButton.focus();
      await waitForStableScroll(page);
      const maintenanceScroll = await page.evaluate(() => window.scrollY);
      const maintenanceTop = (await duplicatesButton.boundingBox())?.y;
      await duplicatesButton.click();
      await duplicatesStarted;
      const pendingDuplicates = page.getByRole("button", {name: "Detectando duplicados…"});
      await expectBusyButtonFocused(pendingDuplicates);
      await expect(unusedButton).toHaveAttribute("aria-disabled", "true");
      expect(await page.evaluate(() => window.scrollY)).toBe(maintenanceScroll);
      expect((await pendingDuplicates.boundingBox())?.y).toBeCloseTo(maintenanceTop!, 0);
      await pendingDuplicates.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
      await unusedButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
      expect(duplicateRequests).toBe(1);
      expect(unusedRequests).toBe(0);
      releaseDuplicates();
      const maintenance = page.locator(".catalog-maintenance");
      await expect(maintenance.getByRole("alert")).toHaveText("No se pudieron detectar duplicados.");
      await expect(duplicatesButton).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(maintenanceScroll);
      expect((await duplicatesButton.boundingBox())?.y).toBeCloseTo(maintenanceTop!, 0);
      await duplicatesButton.click();
      await expect(maintenance.getByRole("status")).toHaveText("0 posibles grupos duplicados detectados.");
      await expect(duplicatesButton).toBeFocused();
      expect(duplicateRequests).toBe(2);
      expect(unusedRequests).toBe(0);
    } finally {
      releaseFavorite();
      releaseDuplicates();
    }
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-C6b Ajustes al retirar la última favorita conserva destino de foco ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    const fixture = await installCategoryCatalogFixture(page);
    await setAppPreferences(page, "mineral", false);
    const favorite = fixture.categories.find((item) => item.id === 9044)!;
    await page.route("**/api/categories/", (route) => {
      expect(route.request().method()).toBe("GET");
      return route.fulfill({json: {categories: fixture.categories}});
    });
    await page.route("**/api/categories/9044/", async (route) => {
      expect(route.request().method()).toBe("PATCH");
      expect(route.request().postDataJSON()).toMatchObject({is_favorite: false});
      favorite.is_favorite = false;
      await route.fulfill({json: {ok: true, category: favorite}});
    });

    await openApp(page, settingsCategoriesPath);
    await waitForSection(page, "Ajustes");
    await page.getByRole("button", {name: "Filtros de categorías"}).click();
    await page.getByRole("button", {name: "Favoritas", exact: true}).click();
    await page.getByRole("button", {name: /^Ver \d+ categoría/}).click();
    const favoriteButton = page.getByRole("button", {name: "Quitar Favorita de favoritas"});
    await favoriteButton.scrollIntoViewIfNeeded();
    await favoriteButton.focus();
    const tree = page.getByRole("region", {name: "Árbol de categorías"});
    const treeHeight = await tree.evaluate((node) => node.getBoundingClientRect().height);
    const scrollBefore = await page.evaluate(() => window.scrollY);

    await favoriteButton.click();
    await expect(favoriteButton).toHaveCount(0);
    await expect(tree).toBeFocused();
    await expect(tree.getByRole("status")).toHaveText("Categoría retirada de favoritas.");
    await expect(tree).toContainText("No hay categorías para este filtro.");
    expect(await tree.evaluate((node) => node.getBoundingClientRect().height)).toBeGreaterThanOrEqual(treeHeight);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-F Automatizaciones ${viewport.slug} vista previa y undo de regla conservan foco ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await installAutomationRuleFixture(page);
    await setAppPreferences(page, "mineral", false);
    const {promise: previewGate, resolve: releasePreview} = Promise.withResolvers<void>();
    const {promise: previewStarted, resolve: markPreviewStarted} = Promise.withResolvers<void>();
    let previewRequests = 0;
    const {promise: undoGate, resolve: releaseUndo} = Promise.withResolvers<void>();
    const {promise: undoStarted, resolve: markUndoStarted} = Promise.withResolvers<void>();
    let undoRequests = 0;
    const impactVersion = "b".repeat(64);
    await page.route("**/api/category-rules/80311/preview/", async (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({expected_category: 2});
      previewRequests += 1;
      markPreviewStarted();
      await previewGate;
      await route.fulfill({json: {ok: true, result: {transactions: 1, bank_rows: 1, csv_rows: 1, total: 3, changes: 2, already_categorized: 1, impact_version: impactVersion, examples: [{description: "Compra supermercado", amount: ""}]}}});
    });
    await page.route("**/api/category-rules/80311/apply/", (route) => {
      expect(route.request().method()).toBe("POST");
      expect(route.request().postDataJSON()).toEqual({impact_version: impactVersion});
      return route.fulfill({json: {ok: true, result: {application_id: 7, transactions: 1, bank_rows: 1, csv_rows: 1, total: 3}}});
    });
    await page.route("**/api/category-rules/80311/undo/7/", async (route) => {
      expect(route.request().method()).toBe("POST");
      undoRequests += 1;
      markUndoStarted();
      await undoGate;
      await route.fulfill({json: {ok: true, partial: false}});
    });

    try {
      await openApp(page, settingsRulesPath);
      await waitForSection(page, "Ajustes");
      const ruleCard = page.locator(".list-card").filter({hasText: "Regla estabilidad E2E"});
      await expect(ruleCard).toBeVisible();
      const title = page.locator(".automation-rule-list").getByRole("heading", {name: "Reglas", exact: true});
      await expect(title).toBeVisible();
      expect(await title.evaluate((node) => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight))).toBeLessThan(1.1);
      const previewButton = ruleCard.locator('button[data-rule-preview-id="80311"]');
      await previewButton.scrollIntoViewIfNeeded();
      await previewButton.focus();
      await waitForStableScroll(page);
      const previewScroll = await page.evaluate(() => window.scrollY);
      const previewTop = (await previewButton.boundingBox())?.y;
      await previewButton.press("Enter");
      await previewStarted;
      await expectBusyButtonFocused(previewButton);
      expect(await page.evaluate(() => window.scrollY)).toBe(previewScroll);
      expect((await previewButton.boundingBox())?.y).toBeCloseTo(previewTop!, 0);
      await previewButton.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
      expect(previewRequests).toBe(1);
      const ruleHeight = (await ruleCard.boundingBox())!.height;
      releasePreview();
      const preview = page.getByRole("dialog", {name: "Vista previa de «Regla estabilidad E2E»"});
      await expect(preview).toBeVisible();
      await expect(preview.locator("[data-initial-focus]")).toBeFocused();
      await expect(preview.getByRole("list", {name: "Ejemplos"})).toContainText("Compra supermercado");
      expect((await ruleCard.boundingBox())!.height).toBeCloseTo(ruleHeight, 0);
      expect(await page.evaluate(() => window.scrollY)).toBe(previewScroll);
      await page.keyboard.press("Escape");
      await expect(previewButton).toBeFocused();
      await expect(preview).toHaveCount(0);
      expect((await previewButton.boundingBox())!.y).toBeCloseTo(previewTop!, 0);
      await previewButton.press("Enter");
      const apply = preview.getByRole("button", {name: "Aplicar cambios"});
      await apply.click();
      const confirm = page.getByRole("dialog", {name: /al histórico/});
      await expect(preview).toHaveCount(0);
      await expect(confirm.getByRole("button", {name: "Cancelar"})).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(preview.locator("[data-initial-focus]")).toBeFocused();
      await expect(confirm).toHaveCount(0);
      await apply.click();
      const finishApply = await startHeightSamples(page, ".category-rule-result-motion", reducedMotion, "applied");
      await confirm.getByRole("button", {name: "Aplicar cambios", exact: true}).click();
      await finishApply();
      await expect(page.getByRole("heading", {name: "Regla aplicada"})).toBeVisible();
      const undoButton = page.getByRole("button", {name: "Deshacer aplicación"});
      await undoButton.scrollIntoViewIfNeeded();
      await undoButton.focus();
      await waitForStableScroll(page);
      const undoScroll = await page.evaluate(() => window.scrollY);
      const undoTop = (await undoButton.boundingBox())?.y;
      await undoButton.press("Enter");
      await undoStarted;
      const pendingUndo = page.getByRole("button", {name: "Deshaciendo…"});
      await expectBusyButtonFocused(pendingUndo);
      expect(await page.evaluate(() => window.scrollY)).toBe(undoScroll);
      expect(Math.abs((await pendingUndo.boundingBox())!.y - undoTop!)).toBeLessThanOrEqual(1);
      await pendingUndo.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
      expect(undoRequests).toBe(1);
      const finishUndo = await startHeightSamples(page, ".category-rule-result-motion", reducedMotion, "undo");
      releaseUndo();
      await finishUndo();
      await expect(page.getByRole("status").filter({hasText: "Aplicación deshecha."})).toContainText("Aplicación deshecha.");
      await expect(previewButton).toBeFocused();
      await expect(previewButton).toBeInViewport();
    } finally {
      releasePreview();
      releaseUndo();
    }
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-I0 Automatizaciones ${viewport.slug} reglas vacías conservan foco y scroll ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await setAppPreferences(page, "mineral", false);
    await installAutomationRuleFixture(page, []);
    await openApp(page, settingsRulesPath);
    await waitForSection(page, "Ajustes");

    const ruleList = page.locator(".settings-category-rules-section .automation-rule-list");
    const opener = ruleList.getByRole("button", {name: "Nueva regla"});
    await expect(ruleList.getByText("Crea una regla para clasificar movimientos por su descripción.", {exact: true})).toBeVisible();
    await opener.scrollIntoViewIfNeeded();
    await opener.evaluate((button) => button.focus({preventScroll: true}));
    await waitForStableScroll(page);
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const topBefore = (await opener.boundingBox())!.y;
    await opener.press("Enter");
    const editor = page.getByRole("dialog", {name: "Nueva regla"});
    await expect(editor.getByLabel("Texto a reconocer")).toBeFocused();
    await expect(editor.getByLabel("Importe máximo")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(editor).toBeHidden();
    await expect(opener).toBeFocused();
    expect((await opener.boundingBox())!.y).toBeCloseTo(topBefore, 0);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    await assertNoDocumentOverflow(page);
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-I1 Automatizaciones crear y editar regla conserva foco ${viewport.slug} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    await setAppPreferences(page, "mineral", false);
    const {categories} = await installCategoryCatalogFixture(page);
    const fixture = await installAutomationRuleFixture(page, []);
    const categoryData = categories.find((item) => item.id === 9041)!;
    const createdRule: CategoryRule = {...automationRule(), id: 80312, description: "Regla E2E", category: categoryData, priority: 10, match_mode: "exact"};
    const updatedRule = {...createdRule, amount_max: 50};
    const {promise: createGate, resolve: releaseCreate} = Promise.withResolvers<void>();
    const {promise: createStarted, resolve: markCreateStarted} = Promise.withResolvers<void>();
    let createRequests = 0;
    const {promise: updateGate, resolve: releaseUpdate} = Promise.withResolvers<void>();
    const {promise: updateStarted, resolve: markUpdateStarted} = Promise.withResolvers<void>();
    let updateRequests = 0;
    await page.route("**/api/category-rules/", async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      expect(route.request().postDataJSON()).toMatchObject({description: "Regla E2E", category: "9041"});
      createRequests += 1;
      markCreateStarted();
      await createGate;
      fixture.rules.push(createdRule);
      await route.fulfill({status: 201, json: {ok: true, rule: createdRule}});
    });
    await page.route("**/api/category-rules/80312/", async (route) => {
      if (route.request().method() !== "PATCH") return route.fallback();
      expect(route.request().postDataJSON()).toMatchObject({amount_max: "50"});
      updateRequests += 1;
      markUpdateStarted();
      await updateGate;
      fixture.rules[0] = updatedRule;
      await route.fulfill({json: {ok: true, rule: updatedRule}});
    });

    try {
      await openApp(page, settingsNewRulePath);
      await waitForSection(page, "Ajustes");
      const ruleList = page.locator(".settings-category-rules-section .automation-rule-list");
      const form = page.getByRole("dialog", {name: /Nueva regla|Editar regla/}).locator("form");
      const description = form.getByLabel("Texto a reconocer");
      await description.fill("Regla E2E");
      await form.getByLabel("Categoría").selectOption({label: "Comida"});
      const save = form.locator("button[type=submit]");
      await save.scrollIntoViewIfNeeded();
      await save.focus();
      await waitForStableScroll(page);
      const createScroll = await page.evaluate(() => window.scrollY);
      const createTop = (await save.boundingBox())?.y;
      await save.press("Enter");
      await createStarted;
      await expect(form).toHaveAttribute("aria-busy", "true");
      await expectBusyButtonFocused(save);
      await expect(description).toBeDisabled();
      expect(await page.evaluate(() => window.scrollY)).toBe(createScroll);
      expect(Math.abs((await save.boundingBox())!.y - createTop!)).toBeLessThanOrEqual(1);
      await form.evaluate(submitAgain);
      expect(createRequests).toBe(1);

      const finishRuleMotionSamples = await startHeightSamples(page, ".category-rule-entry-motion", reducedMotion, "entry");
      releaseCreate();
      await expect(page.getByRole("status")).toContainText("Regla de categoría creada.");
      await expect(form).toBeHidden();
      await expect(ruleList.getByRole("button", {name: "Nueva regla"})).toBeFocused();
      const createdRow = ruleList.locator(".list-card").filter({hasText: "Regla E2E"});
      await expect(createdRow).toBeVisible();
      await finishRuleMotionSamples();
      await expect(form).toBeHidden();

      await createdRow.getByRole("button", {name: "Editar", exact: true}).click();
      await expect(form.getByLabel("Importe máximo")).toBeVisible();
      await form.getByLabel("Importe máximo").fill("50");
      await save.scrollIntoViewIfNeeded();
      await save.focus();
      await waitForStableScroll(page);
      const updateScroll = await page.evaluate(() => window.scrollY);
      const updateTop = (await save.boundingBox())?.y;
      await save.press("Enter");
      await updateStarted;
      await expect(form).toHaveAttribute("aria-busy", "true");
      await expectBusyButtonFocused(save);
      expect(await page.evaluate(() => window.scrollY)).toBe(updateScroll);
      expect(Math.abs((await save.boundingBox())!.y - updateTop!)).toBeLessThanOrEqual(1);
      await form.evaluate(submitAgain);
      expect(updateRequests).toBe(1);
      releaseUpdate();
      await expect(page.getByRole("status")).toContainText("Regla de categoría actualizada.");
      await expect(form).toBeHidden();
      await expect(createdRow.getByRole("button", {name: "Editar", exact: true})).toBeFocused();
    } finally {
      releaseCreate();
      releaseUpdate();
    }
  });
}

for (const {viewport, reducedMotion, settingsScope: scope} of motionStates) {
  addClosureStep(scope, `G12-C3 Ajustes ${viewport.slug} reordenar conserva foco ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
    const {categories} = await installCategoryCatalogFixture(page, true);
    await setAppPreferences(page, "mineral", false);
    const {promise: orderGate, resolve: releaseOrder} = Promise.withResolvers<void>();
    const {promise: orderStarted, resolve: markOrderStarted} = Promise.withResolvers<void>();
    let savedOrder: unknown;
    let orderRequests = 0;
    await page.route("**/api/categories/order/", async (route) => {
      expect(route.request().method()).toBe("PUT");
      orderRequests += 1;
      const payload = route.request().postDataJSON();
      savedOrder = payload;
      if (orderRequests === 1) {
        await route.fulfill({status: 500, contentType: "application/json", body: JSON.stringify({error: "Orden rechazado por fixture."})});
        return;
      }
      markOrderStarted();
      await orderGate;
      for (const [index, {id}] of payload.order.entries()) {
        categories.find((item) => item.id === id)!.sort_order = index;
      }
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true})});
    });

    try {
      await openApp(page, settingsCategoriesPath);
      await waitForSection(page, "Ajustes");
      const tree = page.getByRole("region", {name: "Árbol de categorías"});
      const movingRow = tree.locator('.catalog-row[data-category-id="9041"]');
      const moveMenuTrigger = movingRow.getByRole("button", {name: "Acciones de Comida"});
      const targetRow = tree.locator('.catalog-row[data-category-id="9044"]');
      await expect(movingRow).toBeVisible();
      await expect(tree.locator(".catalog-row")).toHaveCount(3);
      await moveMenuTrigger.scrollIntoViewIfNeeded();
      await moveMenuTrigger.focus();
      const scrollBefore = await page.evaluate(() => window.scrollY);
      const movingTopBefore = (await movingRow.boundingBox())?.y;
      const targetTopBefore = (await targetRow.boundingBox())?.y;
      expect(movingTopBefore).not.toBeUndefined();
      expect(targetTopBefore).not.toBeUndefined();

      await moveMenuTrigger.press("Enter");
      const moveDown = movingRow.getByRole("button", {name: "Bajar posición", exact: true});
      await expect(moveDown).toBeVisible();
      await moveDown.press("Enter");
      await expect(tree.getByRole("alert")).toHaveText("No se pudo guardar el orden. Se restauró la posición anterior.");
      await expect(moveMenuTrigger).toBeFocused();
      await page.waitForFunction(() => {
        const names = Array.from(document.querySelectorAll<HTMLElement>(".catalog-tree .catalog-row .catalog-name strong"), (element) => element.textContent?.trim());
        return names.join("|") === "Comida|Bebidas|Hogar";
      }, undefined, {polling: "raf"});
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      await expect.poll(async () => (await movingRow.boundingBox())?.y ?? Number.POSITIVE_INFINITY).toBeCloseTo(movingTopBefore!, 0);

      await moveMenuTrigger.press("Enter");
      await expect(moveDown).toBeVisible();
      const motionSamplesPromise = page.evaluate(() => new Promise<number[]>((resolve) => {
        const tree = document.querySelector(".catalog-tree");
        const samples: number[] = [];
        let frame = 0;
        const sample = () => {
          const row = document.querySelector<HTMLElement>('.catalog-tree .catalog-row[data-category-id="9041"]');
          if (row) samples.push(row.getBoundingClientRect().top);
          if (frame++ < 23) requestAnimationFrame(sample);
          else resolve(samples);
        };
        const startWhenReordered = () => {
          const names = Array.from(document.querySelectorAll<HTMLElement>(".catalog-tree .catalog-row .catalog-name strong"), (element) => element.textContent?.trim());
          if (names.join("|") !== "Bebidas|Comida|Hogar") return;
          observer.disconnect();
          requestAnimationFrame(sample);
        };
        const observer = new MutationObserver(startWhenReordered);
        if (tree) observer.observe(tree, {childList: true, subtree: true});
        startWhenReordered();
      }));
      await moveDown.press("Enter");
      await orderStarted;
      expect(orderRequests).toBe(2);
      await page.waitForFunction(() => {
        const names = Array.from(document.querySelectorAll<HTMLElement>(".catalog-tree .catalog-row .catalog-name strong"), (element) => element.textContent?.trim());
        return names.join("|") === "Bebidas|Comida|Hogar";
      }, undefined, {polling: "raf"});
      const motionSamples = await motionSamplesPromise;
      await moveMenuTrigger.press("Enter");
      await expect(moveDown).toBeDisabled();
      await expect(moveMenuTrigger).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(moveMenuTrigger).toBeFocused();
      expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
      expect(savedOrder).toEqual({order: [{id: 9044, parent_id: null}, {id: 9041, parent_id: null}, {id: 9045, parent_id: null}]});

      await expect.poll(async () => (await movingRow.boundingBox())!.y - (await targetRow.boundingBox())!.y).toBeGreaterThan(0);
      const movingTopAfter = (await movingRow.boundingBox())!.y;
      expect(motionSamples).toHaveLength(24);
      if (reducedMotion) expect(motionSamples.at(-1)).toBeCloseTo(movingTopAfter, 0);
      expect(motionSamples.some((top) => top > movingTopBefore! + 1 && top < movingTopAfter - 1)).toBe(!reducedMotion);
      await assertNoDocumentOverflow(page);

      const saving = page.locator(".catalog-order-status");
      await expect(saving).toBeVisible();
      const refreshed = page.waitForResponse("**/api/bootstrap/");
      releaseOrder();
      expect((await refreshed).ok()).toBe(true);
      await expect(saving).toHaveCount(0);
      await expect(tree.getByRole("status")).toHaveText("Orden de categorías guardado.");
      await expect(tree.locator(".catalog-row .catalog-name strong")).toHaveText(["Bebidas", "Comida", "Hogar"]);
    } finally {
      releaseOrder();
    }
  });
}

for (const {viewport, input, reducedMotion} of focusMotionPairwiseStates(viewports)) {
  addClosureStep("recovery-shared", `Crear copia conserva el foco ${viewport.slug} ${input} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
        await page.setViewportSize({width: viewport.width, height: viewport.height});
        await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
        const fixture = await installBackupFixture(page);
        await setAppPreferences(page, "mineral", false);
        await openApp(page, "/?tab=settings");
        await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
        await page.getByRole("button", {name: /Datos y copias/}).click();
        const panel = page.locator(".recovery-panel");
        const create = panel.locator(".recovery-actions .ui-button").first();
        await expect(panel.locator(".recovery-status")).toContainText("Todavía no hay una copia programada");
        await create.scrollIntoViewIfNeeded();
        if (input === "teclado") await create.focus();
        else await expect(create).not.toBeFocused();
        const backupScroll = await page.evaluate(() => window.scrollY);
        if (input === "teclado") await create.press("Enter");
        else await create.click();
        await fixture.backupFailureReached;
        await expect(create).toHaveAttribute("aria-busy", "true");
        await expect(create).toHaveAttribute("aria-disabled", "true");
        expect(await create.evaluate((button: HTMLButtonElement) => button.disabled)).toBe(false);
        await expect(create).toBeFocused();
        await create.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
        expect(fixture.backupRequests).toBe(1);
        fixture.releaseBackupFailure();
        await expect(panel.getByRole("alert")).toContainText("No se pudo crear la copia de seguridad.");
        await expect(create).toBeFocused();
        await expect(create).toBeInViewport();
        expect(await page.evaluate(() => window.scrollY)).toBe(backupScroll);

        if (input === "teclado") await create.press("Enter");
        else await create.click();
        await fixture.backupSuccessReached;
        expect(fixture.backupRequests).toBe(2);
        await expect(create).toHaveAttribute("aria-busy", "true");
        await expect(create).toBeFocused();
        fixture.releaseBackupSuccess();
        await expect(panel.locator(".recovery-status")).toContainText("manual-fixture.zip");
        await expect(panel.locator(".recovery-status")).toContainText("Último archivo disponible:");
        await expect(create).toBeFocused();
        await expect(create).toBeInViewport();
        expect(await page.evaluate(() => window.scrollY)).toBe(backupScroll);

        await expect(panel.locator('input[type="file"]')).toHaveCount(0);
        await expect(panel.getByRole("link", {name: "Excel", exact: true})).toHaveAttribute("href", "/exportar/excel/");
        await expect(panel.getByRole("link", {name: "Exportación portable"})).toHaveAttribute("href", "/api/recovery/export/");
  });
}

addClosureStep("recovery-shared", "El resultado de la consulta mantiene visible la exportación elegida", async (page) => {
  await page.setViewportSize({width: 568, height: 320});
  const fixture = await installRecoveryStatusRetryFixture(page);
  await openApp(page, "/?tab=settings&settings_section=data");
  await fixture.failureReached;
  await page.evaluate(() => document.documentElement.style.fontSize = "32px");
  fixture.releaseFailure();
  const panel = page.locator(".recovery-panel");
  await panel.getByRole("button", {name: "Reintentar consulta"}).press("Enter");
  await fixture.successReached;
  const excel = panel.getByRole("link", {name: "Excel", exact: true});
  await excel.focus();
  fixture.releaseSuccess();
  await expect(panel.getByRole("status")).toContainText("Todavía no hay una copia programada");
  await expect(excel).toBeFocused();
  await expect.poll(() => excel.evaluate(link => {
    const rect = link.getBoundingClientRect();
    return rect.top >= document.querySelector(".app-header")!.getBoundingClientRect().bottom &&
      rect.bottom <= document.querySelector(".bottom-nav")!.getBoundingClientRect().top;
  })).toBe(true);
  expect(fixture.requests).toBe(2);
});

for (const viewport of viewports) {
  for (const input of ["teclado", "puntero"] as const) {
    addClosureStep("recovery-shared", `Reintentar consulta de copias conserva foco ${viewport.slug} ${input}`, async (page) => {
        await page.setViewportSize({width: viewport.width, height: viewport.height});
        const fixture = await installRecoveryStatusRetryFixture(page);
        await setAppPreferences(page, "mineral", false);
        await openApp(page, "/?tab=settings");
        await expect(page.getByRole("heading", {name: "Ajustes", exact: true})).toBeVisible();
        await page.getByRole("button", {name: /Datos y copias/}).click();
        const panel = page.locator(".recovery-panel");
        await expect(panel).toBeVisible();
        const recoveryStatus = panel.locator(".recovery-status");
        await fixture.failureReached;
        await expect(recoveryStatus).toHaveAttribute("aria-busy", "true");
        fixture.releaseFailure();

        await expect(panel.getByRole("alert")).toContainText("No se pudo consultar el estado de las copias.");
        await expect(panel.getByText("No se pudo consultar el estado de las copias.", {exact: true})).toHaveCount(1);
        const retry = panel.getByRole("button", {name: /Reintentar consulta|Consultando copias/});
        await expect(retry).toBeVisible();
        await expect(page.locator(".view-stack > .message.error")).toHaveCount(0);
        await retry.scrollIntoViewIfNeeded();
        if (input === "teclado") await retry.focus();
        const retryScroll = await page.evaluate(() => window.scrollY);
        if (input === "teclado") await retry.press("Enter");
        else await retry.click();
        await fixture.successReached;
        await expect(retry).toHaveAttribute("aria-busy", "true");
        await expect(recoveryStatus).toHaveAttribute("aria-busy", "true");
        await expect(panel.getByRole("alert")).toHaveCount(0);
        await expect(panel.getByText("No se pudo consultar el estado de las copias.")).toHaveCount(0);
        await expect(retry).toHaveAttribute("aria-disabled", "true");
        expect(await retry.evaluate((button: HTMLButtonElement) => button.disabled)).toBe(false);
        await expect(retry).toBeFocused();
        await retry.evaluate((button) => button.dispatchEvent(new MouseEvent("click", {bubbles: true})));
        expect(fixture.requests).toBe(2);
        fixture.releaseSuccess();

        await expect(recoveryStatus).toContainText("Todavía no hay una copia programada");
        await expect(recoveryStatus).toBeFocused();
        await expect(panel.getByRole("alert")).toHaveCount(0);
        await waitForStableScroll(page);
        const expectedScrollAfterAlertExit = await page.evaluate((previousScroll) => Math.min(previousScroll, Math.max(0, document.documentElement.scrollHeight - innerHeight)), retryScroll);
        // The layout height rounds to an integer, while WebKit can clamp fractional scroll positions.
        expect(Math.abs((await page.evaluate(() => window.scrollY)) - expectedScrollAfterAlertExit)).toBeLessThanOrEqual(1);
        expect(fixture.requests).toBe(2);
    });
  }
}

for (const viewport of viewports) {
  const scope: ClosureScope = assignedBrowser(viewport) === "@chromium-only" ? "core-chromium" : "core-webkit";
  addClosureStep(scope, `U6 estado global loading ${viewport.slug}`, async (page, testInfo) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    const {promise: bootstrapGate, resolve: releaseBootstrap} = Promise.withResolvers<void>();
    await page.route("**/api/bootstrap/", async (route) => {
      await bootstrapGate;
      await route.continue();
    });

    const navigation = page.goto("/");
    await expect(page.getByText("Cargando la aplicación…")).toBeVisible();
    await screenshotEvidence(page, testInfo, `${viewport.slug}-global-loading.png`);
    releaseBootstrap();
    await navigation;
    await waitForSection(page, "Resumen");
  });

  addClosureStep(scope, `U6 estado global fatal ${viewport.slug}`, async (page, testInfo) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    await page.route("**/api/bootstrap/", async (route) => {
      await route.fulfill({status: 503, contentType: "application/json", body: '{"detail":"U6 deterministic failure"}'});
    });
    await page.goto("/");
    await expect(page.getByRole("heading", {name: "No se pudo cargar la aplicación", exact: true})).toBeVisible();
    await expect(page.getByRole("button", {name: "Reintentar", exact: true})).toBeVisible();
    await screenshotEvidence(page, testInfo, `${viewport.slug}-global-fatal.png`);
    await assertNoDocumentOverflow(page);
  });
}

registerClosureGroup("core-chromium", "Cierre global UI núcleo y estados U6 @chromium-only");
registerClosureGroup("core-webkit", "Cierre global UI núcleo y estados U6 @webkit-only");
registerClosureGroup("settings-chromium", "Cierre global UI Ajustes y Automatizaciones @chromium-only");
registerClosureGroup("settings-webkit", "Cierre global UI Ajustes y Automatizaciones @webkit-only");
registerClosureGroup("recovery-shared", "Cierre global UI copias de seguridad y recuperación");
