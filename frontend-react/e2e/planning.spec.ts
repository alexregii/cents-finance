import {readFileSync} from "node:fs";
import type {Page, TestInfo} from "playwright/test";
import {expect, openApp, openCreation, replaceControlledInput, appStep, test, toggleAmounts} from "./helpers";
import {expectDialogDismissal, expectBusyButtonFocused} from "./dialog-helpers";
import {es} from "../src/shared/i18n/es";
import {en} from "../src/shared/i18n/en";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";

const planningFixture = JSON.parse(readFileSync(new URL("./fixtures/planning-2026-09-08.json", import.meta.url), "utf8"));

async function marginText(page: Page) {
  return page.locator(".planning-calendar-margin strong, .planning-calendar-summary strong").allTextContents();
}

async function openSavingsGoal(page: Page) {
  const panel = page.locator(".planning-savings-goal");
  await panel.getByRole("button", {name: "Editar objetivo de ahorro", exact: true}).click();
  await expect(panel.getByRole("dialog", {name: "Objetivo de ahorro"})).toBeVisible();
  await expect(panel.getByLabel("Porcentaje")).toBeVisible();
  await expect(panel.getByLabel("Porcentaje")).toBeFocused();
}

function addIsoDays(value: string, days: number) {
  const result = new Date(`${value}T00:00:00Z`);
  result.setUTCDate(result.getUTCDate() + days);
  return result.toISOString().slice(0, 10);
}

function liquidityFlow(sourceId: number, accountId: number, date: string, kind: "income" | "expense", state: "confirmed" | "forecast", amount: number, description: string) {
  return {
    source_id: sourceId,
    account_id: accountId,
    date,
    kind,
    state,
    amount,
    signed_amount: kind === "expense" ? -amount : amount,
    description,
    origin: state === "confirmed" ? "manual" : "recurring",
    transfer_group: "",
  };
}

function liquidityPayload(accountId: number, dateFrom: string, dateTo: string) {
  const account = planningFixture.accounts.find((item: {id: number}) => item.id === accountId) ?? planningFixture.accounts[0];
  const salary = liquidityFlow(9, accountId, dateFrom, "income", "forecast", 80, "Nómina pendiente");
  const rent = liquidityFlow(10, accountId, dateFrom, "expense", "forecast", 20, "Alquiler previsto");
  const subscription = liquidityFlow(11, accountId, dateFrom, "expense", "forecast", 10, "Suscripción prevista");
  const purchase = liquidityFlow(21, accountId, addIsoDays(dateFrom, 1), "expense", "confirmed", 200, "Factura médica");
  const dailySeries = [];
  let running = 100;
  let minimumBalance = running;
  let minimumDate = dateFrom;
  let firstDeficitDate: string | null = running < 0 ? dateFrom : null;
  for (let date = dateFrom; date <= dateTo; date = addIsoDays(date, 1)) {
    const confirmed = date === purchase.date ? [purchase] : [];
    const forecast = date === dateFrom ? [salary, rent, subscription] : [];
    const confirmedNet = confirmed.reduce((total, item) => total + item.signed_amount, 0);
    const forecastNet = forecast.reduce((total, item) => total + item.signed_amount, 0);
    const opening = running;
    const closing = opening + confirmedNet + forecastNet;
    const day = {
      date,
      opening_balance: opening,
      closing_balance: closing,
      confirmed_net_cashflow: confirmedNet,
      forecast_net_cashflow: forecastNet,
      confirmed_income: 0,
      confirmed_expense: confirmed.reduce((total, item) => total + item.amount, 0),
      confirmed_transfer_net: 0,
      forecast_income: forecast.filter((item) => item.kind === "income").reduce((total, item) => total + item.amount, 0),
      forecast_expense: forecast.filter((item) => item.kind === "expense").reduce((total, item) => total + item.amount, 0),
      forecast_transfer_net: 0,
      cashflows: [...confirmed, ...forecast],
    };
    dailySeries.push(day);
    if (closing < minimumBalance) {
      minimumBalance = closing;
      minimumDate = date;
    }
    if (firstDeficitDate === null && closing < 0) firstDeficitDate = date;
    running = closing;
  }
  const accountResult = {
    account_id: accountId,
    name: account.name,
    status: "known",
    starting_balance: 100,
    provenance: {kind: "bank_booked_balance", cut_date: addIsoDays(dateFrom, -1), observed_at: "2026-09-08T10:00:00Z", balance_type: "CLBD", currency: "EUR"},
    unknown_reasons: [],
    starting_adjustments: [],
    minimum_balance: minimumBalance,
    minimum_date: minimumDate,
    first_deficit_date: firstDeficitDate,
    daily_series: dailySeries,
  };
  return {
    date_from: dateFrom,
    date_to: dateTo,
    currency: "EUR",
    status: "known",
    accounts: [accountResult],
    starting_balance: 100,
    daily_series: dailySeries.map((day) => ({...day, accounts: [{account_id: accountId, status: "known", balance: day.closing_balance}]})),
    minimum_balance: minimumBalance,
    minimum_date: minimumDate,
    first_deficit_date: firstDeficitDate,
    assumptions: ["Los saldos son cierres diarios."],
  };
}

const scenarioTimeout = 45_000;

// Narrow Chromium captures showed text antialiasing differences across processes.
// Both engines use the same tolerance at 320 and 1280 px.
const planningScreenshotOptions = {fullPage: true, maxDiffPixelRatio: 0.03};

function planningSnapshot(width: number, testInfo: TestInfo) {
  return `planning-full-${width}-${testInfo.project.name}.png`;
}

function heldRequest() {
  const {promise: gate, resolve: release} = Promise.withResolvers<void>();
  const {promise: started, resolve: markStarted} = Promise.withResolvers<void>();
  return {gate, started, release, markStarted};
}

async function startResultHeightProbe(page: Page, selector: string) {
  return page.evaluateHandle((selector) => {
    const samples: number[] = [];
    const sample = () => {
      const height = document.querySelector(selector)?.getBoundingClientRect().height;
      if (height) samples.push(height);
      frame = requestAnimationFrame(sample);
    };
    let frame = requestAnimationFrame(sample);
    return () => {
      cancelAnimationFrame(frame);
      const height = document.querySelector(selector)?.getBoundingClientRect().height ?? 0;
      const intermediate = samples.filter((sample) => sample > 1 && sample < height - 1);
      return {
        height,
        sampleCount: samples.length,
        intermediateRange: intermediate.length ? Math.max(...intermediate) - Math.min(...intermediate) : 0,
      };
    };
  }, selector);
}

function addPlanningStep(
  browserTag: "@chromium-only" | "@webkit-only",
  title: string,
  run: (page: Page, testInfo: TestInfo) => Promise<void>,
) {
  test(`Plan conserva escenarios, previsión, metas y foco ${browserTag} — ${title}`, appStep(scenarioTimeout, async (page, testInfo) => {
    await preparePlanningPage(page);
    await run(page, testInfo);
  }));
}

async function preparePlanningPage(page: Page) {
  // Freeze the reporting date while keeping the browser's real layout and animation frames.
  await page.clock.setFixedTime("2026-09-08T12:00:00+02:00");
  await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: planningFixture}));
  await page.route(`**/api/planning/calendar/?month=${planningFixture.period.month}`, async (route) => {
    const response = await route.fetch();
    const calendar = await response.json();
    await route.fulfill({response, json: {...calendar, period: planningFixture.period}});
  });
  await page.route("**/api/planning/liquidity/**", (route) => {
    const url = new URL(route.request().url());
    const accountId = Number(url.searchParams.get("account"));
    const dateFrom = url.searchParams.get("date_from") || "2026-09-08";
    const dateTo = url.searchParams.get("date_to") || "2026-10-07";
    return route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(liquidityPayload(accountId, dateFrom, dateTo))});
  });
}

for (const [locale, text, status, asOf, partial, method] of [
  ["es", es, "past", "2026-10-01", false, "planning.proj.methodClosed"],
  ["en", en, "current", "2026-09-30", false, "planning.proj.methodClosed"],
  ["fr", fr, "future", "2026-08-31", false, "planning.proj.methodFuture"],
  ["de", de, "current", "2026-09-08", true, "planning.proj.methodCombined"],
] as const) {
  test("Plan localiza la previsión y admite texto ampliado · " + locale, async ({page}) => {
    await preparePlanningPage(page);
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
      ...planningFixture, period: {...planningFixture.period, status, as_of: asOf, partial},
    }}));
    await openApp(page, "/?tab=planning&plan_month=2026-09#planning-forecast");
    await expect(page.locator(".planning-projection-panel")).toContainText(text[method]);
    const note = page.locator("#planning-section-period");
    const month = new Intl.DateTimeFormat(locale, {month: "long", year: "numeric"}).format(new Date(2026, 8, 1));
    await expect(note).toContainText(text["dashboard.planOfMonth"].replace("{month}", month));
    if (status === "current" && !partial) {
      await expect(note).not.toContainText(text["planning.partialPeriod"]);
      await expect(note).toContainText(text["planning.dataAsOf"].split("{date}")[0]);
    } else {
      await expect(note).toContainText(text[status === "past" ? "planning.closedPeriod" :
        status === "future" ? "planning.forecast" : "planning.partialPeriod"]);
    }
    await page.evaluate(async () => {
      document.documentElement.style.fontSize = "125%";
      await document.fonts.ready;
    });
    for (const width of [320, 360, 390, 1280]) {
      await page.setViewportSize({width, height: 844});
      for (const [hash, name] of [["savings", text["planning.obj.addGoal"]], ["recurring-rules", text[width >= 1024 ? "planning.forms.newRecurring" : "planning.rules.addEmpty"]]]) {
        await page.evaluate(hash => {location.hash = "planning-" + hash;}, hash);
        const action = page.getByRole("button", {name, exact: true});
        await expect(action).toBeVisible();
        await expect.poll(() => action.evaluate(button => {
          const box = button.getBoundingClientRect();
          return Math.max(-box.left, box.right - window.innerWidth, button.scrollWidth - button.clientWidth);
        })).toBeLessThanOrEqual(1);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    }
  });
}

test("Plan calcula la liquidez con la fecha del servidor aunque el dispositivo vaya atrasado", appStep(scenarioTimeout, async (page) => {
  await page.clock.setFixedTime(new Date(Date.now() - 2 * 86_400_000));
  const plan = page.waitForResponse(/\/api\/planning\/\?month=/);
  await openApp(page, "/?tab=planning&plan_month=2026-07#planning-forecast");
  const today = (await (await plan).json()).period.as_of;
  await page.getByRole("button", {name: "Cambiar cuenta, fechas y escenario"}).click();
  const filters = page.getByRole("dialog", {name: "Previsión diaria"});
  await expect(filters.getByLabel("Desde")).toHaveValue(today);
  await expect(filters.getByLabel("Hasta")).toHaveValue(addIsoDays(today, 29));
  await filters.getByLabel("Hasta").fill(addIsoDays(today, 89));
  const forecast = page.waitForResponse(/\/api\/planning\/liquidity\/\?/);
  await filters.getByRole("button", {name: "Calcular", exact: true}).click();
  const response = await forecast;
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({date_from: today, date_to: addIsoDays(today, 89)});
}));

test("Plan recibe el foco por suscripciones y recurrentes sin recuperarlo al calcular liquidez", appStep(scenarioTimeout, async (page) => {
  await preparePlanningPage(page);
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=planning#planning-candidates-heading");
  const candidates = page.getByRole("heading", {name: "Suscripciones por revisar"});
  await expect(candidates).toBeFocused();
  await expect(candidates).toBeInViewport({ratio: 1});

  await page.getByRole("link", {name: "Volver al calendario"}).click();
  await expect(page.locator("#planning-all")).toBeFocused();
  await page.getByRole("link", {name: /Previsión y liquidez/}).click();
  const calculate = page.getByRole("button", {name: "Calcular previsión"});
  await calculate.click();
  await expect(page.locator(".planning-liquidity-outcome")).toBeVisible();
  await expect(page.getByRole("button", {name: "Actualizar previsión"})).toBeInViewport();
  await expect(candidates).toBeHidden();
  await expect(page.locator("#planning-candidates-heading")).not.toBeFocused();
  expect(new URL(page.url()).hash).toBe("");

  await openApp(page, "/?tab=planning#planning-recurring-rules");
  await expect(page.locator("#planning-recurring-rules")).toBeFocused();
  await expect(page.getByRole("heading", {name: "Recurrentes configurados"})).toBeInViewport();
  await page.locator(".planning-calendar-margin").click();
  await page.getByRole("link", {name: "Revisar objetivo de ahorro"}).click();
  await expect(page.locator("#planning-savings-goal")).toBeFocused();
  await expect(page.getByRole("button", {name: "Editar objetivo de ahorro"})).toBeInViewport();
}));

test("Plan cuenta las suscripciones por revisar y mantiene el foco al mostrar las ocho", appStep(scenarioTimeout, async (page) => {
  await preparePlanningPage(page);
  const suggestions = Array.from({length: 8}, (_, index) => ({
    ...planningFixture.subscription_candidates[0], key: "sub-" + index, description: "Servicio " + index,
    review_status: "pending", reviewed_status: index ? null : "accepted", review_reason: index ? "new" : "review_due",
  }));
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, period: {...planningFixture.period, status: "past", partial: false, as_of: "2026-10-01"},
    subscription_candidates: suggestions,
    calendar_subscriptions: [{transaction_ids: ["1"], rule_ids: [], annual_cost: 144, changed_id: null, previous_median: 12}],
  }}));
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const link = page.getByRole("link", {name: "Suscripciones por revisar 8", exact: true});
  await link.press("Enter");
  const panel = page.locator(".planning-candidates-panel");
  await expect(panel).toContainText("Hasta 8 sugerencias según tus pagos de octubre de 2026 y los 5 meses anteriores");
  const rows = panel.locator(".planning-candidate");
  await expect(rows).toHaveCount(3);
  await panel.getByRole("button", {name: "Ver 3 más"}).press("Enter");
  await expect(rows).toHaveCount(6);
  await expect(rows.nth(3)).toBeFocused();
  await panel.getByRole("button", {name: "Ver 2 más"}).press("Enter");
  await expect(rows).toHaveCount(8);
  await expect(rows.nth(6)).toBeFocused();
  await page.getByRole("link", {name: "Volver al calendario"}).press("Enter");
  await expect(link).toBeFocused();
}));

test("Plan permite abrir las decisiones guardadas con texto al doble sin recortar el panel", appStep(scenarioTimeout, async page => {
  await preparePlanningPage(page);
  const [pending, saved] = planningFixture.subscription_candidates;
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, subscription_candidates: [
      pending, {...saved, review_status: "dismissed", reviewed_status: "dismissed", review_reason: ""},
    ],
  }}));
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-candidates-heading");
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  const panel = page.locator(".planning-candidates-panel");
  const decisions = panel.getByRole("button", {name: /Decisiones guardadas/});
  await expect(decisions).toBeVisible();
  await expect.poll(() => panel.evaluate(section => {
    const bounds = section.getBoundingClientRect();
    return [...section.querySelectorAll(".section-heading p, button")].every(control => {
      const {left, right} = control.getBoundingClientRect();
      return left >= bounds.left && right <= bounds.right && control.scrollWidth <= control.clientWidth;
    });
  })).toBe(true);
  await decisions.press("Enter");
  const dialog = page.getByRole("dialog", {name: "Decisiones guardadas"});
  await expect(dialog.getByRole("listitem")).toHaveCount(1);
  await page.keyboard.press("Escape");
  await expect(decisions).toBeFocused();
}));

test("Plan vuelve al enlace de origen al regresar al calendario o usar Atrás", appStep(scenarioTimeout, async (page) => {
  await preparePlanningPage(page);
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const subscriptions = page.locator('.planning-sections a[href="#planning-candidates-heading"]');
  await subscriptions.press("Enter");
  await expect(page.locator("#planning-candidates-heading")).toBeFocused();
  await page.getByRole("link", {name: "Volver al calendario"}).press("Enter");
  await expect(subscriptions).toBeFocused();
  await expect.poll(() => subscriptions.evaluate(link => {
    const bottom = document.querySelector(".bottom-nav")!.getBoundingClientRect().top;
    return link.getBoundingClientRect().bottom - bottom;
  })).toBeLessThanOrEqual(0);
  const recurring = page.locator('.planning-sections a[href="#planning-recurring-rules"]');
  await page.keyboard.press("Shift+Tab");
  await expect(recurring).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page.locator("#planning-recurring-rules")).toBeFocused();
  await page.goBack();
  await expect(recurring).toBeFocused();
  await expect(page).toHaveURL(url => url.searchParams.get("plan_month") === "2026-09" && url.hash === "#planning-all");
}));

function monthlyRule(id: number) {
  return {
    id, name: "Pago " + id, kind: "expense", amount: 25, account: planningFixture.accounts[0],
    category: planningFixture.categories.find((category: {kind: string}) => category.kind === "expense"),
    frequency: "monthly", frequency_display: "Mensual", day_of_month: 8, start_date: "2026-09-08",
    end_date: "", notes: "", active: true, lifecycle: "active", affects_selected_month: true,
  };
}

test("Plan conserva el mes y la vuelta junto a cada destino incluso en listas largas", appStep(scenarioTimeout, async page => {
  await preparePlanningPage(page);
  const rules = Array.from({length: 12}, (_, index) => monthlyRule(index + 1));
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {...planningFixture, rules}}));
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const note = page.locator("#planning-section-period");
  const back = page.getByRole("link", {name: "Volver al calendario"});
  for (const [width, height] of [[1366, 768], [390, 844]]) {
    await page.setViewportSize({width, height});
    for (const key of ["budgets", "savings", "forecast", "recurring-rules", "candidates-heading"]) {
      const link = page.locator(`.planning-sections a[href="#planning-${key}"]`);
      await link.press("Enter");
      const section = page.locator(`#planning-${key}`);
      await expect(section).toBeFocused();
      const currentList = ["savings", "recurring-rules", "candidates-heading"].includes(key);
      await expect(section).toHaveAccessibleDescription(currentList ?
        width >= 1024 ? "Datos a 08/09/2026" : "Plan de septiembre de 2026 · Datos a 08/09/2026" :
        "Plan de septiembre de 2026 · Periodo parcial · Datos a 08/09/2026");
      await expect.poll(() => note.evaluate(element => {
        const header = document.querySelector(".app-header")!.getBoundingClientRect();
        const rect = element.getBoundingClientRect();
        return rect.top >= header.bottom && rect.bottom <= window.innerHeight;
      })).toBe(true);
      await page.keyboard.press("Shift+Tab");
      await expect(back).toBeFocused();
      await page.keyboard.press("Enter");
      await expect(link).toBeFocused();
    }
  }
  await page.setViewportSize({width: 568, height: 320});
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await page.locator('.planning-sections a[href="#planning-forecast"]').press("Enter");
  await expect(page.locator("#planning-forecast")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(back).toBeFocused();
  await expect.poll(() => back.evaluate(link => {
    const header = document.querySelector(".app-header")!.getBoundingClientRect();
    const nav = document.querySelector(".bottom-nav")!.getBoundingClientRect();
    const rect = link.getBoundingClientRect();
    return rect.top >= header.bottom && rect.bottom <= nav.top;
  })).toBe(true);
}));

test("Plan conserva los enlaces y las acciones de cada panel con texto al 200 %", appStep(scenarioTimeout, async page => {
  await preparePlanningPage(page);
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, rules: [monthlyRule(1)],
    calendar_subscriptions: [{transaction_ids: [], rule_ids: [1], annual_cost: 300, changed_id: null, previous_median: 25}],
  }}));
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  for (const [section, selector, count] of [
    ["recurring-rules", "#planning-recurring-rules a[href]", 2],
    ["forecast", ".planning-liquidity-panel .ui-icon-button, .planning-liquidity-summary > button", 2],
    ["candidates-heading", ".planning-candidates-panel a[href='#planning-subscriptions'], [data-candidate-action='review']", 3],
  ] as const) {
    await page.locator('.planning-sections a[href="#planning-' + section + '"]').press("Enter");
    const controls = page.locator(selector);
    await expect(controls).toHaveCount(count);
    for (const control of await controls.all()) {
      await control.evaluate(link => link.scrollIntoView({block: "center", behavior: "instant"}));
      // A panel can clip its children without widening the document.
      await expect.poll(() => control.evaluate(link => {
        const {left, right, y, height} = link.getBoundingClientRect();
        const panel = link.closest(".panel")!.getBoundingClientRect();
        return left >= panel.left && right <= panel.right && link.scrollWidth <= link.clientWidth + 1 &&
          [left + 6, right - 6].every(x => link.contains(document.elementFromPoint(x, y + height / 2)));
      })).toBe(true);
    }
    if (section === "candidates-heading") {
      const review = controls.last();
      await review.focus();
      await expect(review).toBeFocused();
      expect(await review.evaluate(button => {
        const style = getComputedStyle(button);
        const edge = button.closest(".planning-candidate")!.getBoundingClientRect().right;
        const width = parseFloat(style.outlineWidth);
        return width > 0 && button.getBoundingClientRect().right + width + parseFloat(style.outlineOffset) <= edge;
      })).toBe(true);
    }
    await page.locator(".planning-back").press("Enter");
  }
}));

test("Plan explica los avisos con margen positivo y abre los presupuestos del mes", appStep(scenarioTimeout, async (page) => {
  await preparePlanningPage(page);
  const budget = (id: number, spent: number) => ({
    id, category: planningFixture.categories[id - 1], limit: 100, spent, remaining: 100 - spent,
    percent: spent, actual_percent: spent, projected_percent: 130, pace: "high",
  });
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, budget_progress: [budget(1, 120), budget(2, 60)],
    margin: {...planningFixture.margin, expected_income: 831.17, confirmed_expense: 180, available: 351.17},
  }}));
  await page.setViewportSize({width: 1366, height: 768});
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const margin = page.getByRole("button", {name: /Margen previsto 351,17\s*€ Has superado 1 presupuesto/});
  await expect(margin).toHaveAccessibleName(/Al ritmo actual, superarás 1 presupuesto/);
  await page.setViewportSize({width: 320, height: 700});
  await expect(margin).toHaveAccessibleName(/Ver más avisos/);
  await margin.press("Enter");
  const detail = page.getByRole("dialog", {name: "Margen mensual previsto"});
  await expect(detail.getByText("Al ritmo actual, superarás 1 presupuesto")).toBeVisible();
  await detail.getByRole("link", {name: "Revisar presupuestos"}).filter({hasText: "Has superado 1 presupuesto"}).press("Enter");
  await expect(page.locator("#planning-budgets")).toBeFocused();
  await expect(page.locator("#planning-budgets .budget-row")).toHaveCount(2);
  expect(new URL(page.url()).searchParams.get("plan_month")).toBe("2026-09");
}));

addPlanningStep("@chromium-only", "La previsión permite revisar las cinco categorías del mes seleccionado", async (page) => {
  const watchlist = ["Salidas", "Viajes", "Alimentación", "Vivienda", "Ocio"].map((label, index) => ({
    label, projected: 640 - index * 40, baseline: 250, difference: 390 - index * 40,
    filters: {category: index + 1, kind: "expense", analytics: "included"},
  }));
  await page.route(/\/api\/planning\/\?month=2026-09/, (route) => route.fulfill({json: {
    ...planningFixture, projection: {...planningFixture.projection, category_watchlist: watchlist},
  }}));
  await page.setViewportSize({width: 320, height: 700});
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-forecast");
  const links = page.locator(".planning-watchlist").getByRole("link");
  await expect(links).toHaveCount(5);
  await links.last().click();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "transactions"
    && url.searchParams.get("month") === "2026-09" && url.searchParams.get("category") === "5"
    && url.searchParams.get("kind") === "expense" && url.searchParams.get("analytics") === "included");
});

test("el acceso a Añadir meta lleva al propósito y al guardar muestra la meta creada", async ({page}, testInfo) => {
  await page.setViewportSize(testInfo.project.name === "webkit" ? {width: 320, height: 700} : {width: 1280, height: 840});
  await openApp(page, "/?tab=planning#planning-objective-create");
  const form = page.getByRole("dialog", {name: "Añadir meta"});
  const name = form.getByLabel("Nombre de la meta");
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport();
  await name.fill("Viaje de fin de curso");
  await form.getByLabel("Importe objetivo").fill("660");
  await form.getByLabel("Fecha objetivo").fill("2031-07-26");
  await form.getByRole("button", {name: "Crear meta"}).press("Enter");
  const assigned = page.locator(".planning-objective-row").filter({hasText: "Viaje de fin de curso"}).getByLabel("Importe asignado");
  await expect(assigned).toBeFocused();
  await expect(assigned).toBeInViewport();
  await expect(assigned).toHaveValue("0.00");
  await expect(form).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", {name: "Gestionar meta Viaje de fin de curso"})).toBeFocused();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "planning" && url.hash === "#planning-savings");
  await openCreation(page, "Añadir al plan");
  await page.getByRole("button", {name: "Meta de ahorro", exact: true}).click();
  await expect(name).toBeFocused();
  await expect(name).toHaveValue("");
  await name.fill("Otro viaje");
  await page.keyboard.press("Escape");
  const addGoal = page.getByRole("button", {name: "Añadir meta", exact: true});
  await expect(addGoal).toBeFocused();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "planning" && url.hash === "#planning-savings");
  await addGoal.press("Enter");
  await expect(name).toHaveValue("Otro viaje");
  await expect(name).toBeFocused();
  await form.getByRole("button", {name: "Cerrar creación de meta"}).click();
  await expect(addGoal).toBeFocused();
});

test("Plan muestra el límite del presupuesto preparado al entrar por enlace @webkit-only", appStep(scenarioTimeout, async (page) => {
  for (const width of [320, 1280]) {
    await page.setViewportSize({width, height: 700});
    await openApp(page, "/?tab=planning&plan_month=2026-07&budget_category=3");
    const limit = page.getByLabel("Límite", {exact: true});
    await expect(limit).toBeFocused();
    await expect.poll(() => limit.evaluate((field) => {
      const {top, bottom} = field.getBoundingClientRect();
      const header = document.querySelector(".app-header")!.getBoundingClientRect();
      const bar = document.querySelector(".bottom-nav")?.getBoundingClientRect();
      return top >= header.bottom && bottom <= (bar?.height ? bar.top : innerHeight);
    })).toBe(true);
    await expect(limit).toHaveValue("");
    await expect(page.getByRole("status").filter({hasText: "Presupuesto preparado para Comida E2E"})).toBeInViewport();
  }
}));

test("Calendario de Plan mantiene los días y el detalle legibles con movimientos reales @chromium-only", appStep(scenarioTimeout, async (page) => {
  await page.setViewportSize({width: 320, height: 700});
  await openApp(page, "/?tab=planning&plan_month=2026-07#planning-recurring-rules");
  await page.getByRole("button", {name: "Añadir un ingreso o pago recurrente"}).click();
  const name = page.locator(".planning-composers").getByRole("textbox", {name: "Nombre", exact: true});
  await expect(name).toBeFocused();
  await expect(name).toBeInViewport({ratio: 1});
  const day = page.locator('.planning-calendar-day[data-date="2026-07-02"]');
  await expect(day).toHaveAccessibleName(/jueves,? 2 de julio.*confirmado.*ingresos/);
  await expect(page.locator(".planning-calendar-weekdays span").nth(4)).toHaveText("Jue");
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({width, height: 800});
    await expect(day.locator(".planning-calendar-day-signals .confirmed")).toBeVisible();
    expect(await page.locator(".planning-calendar-day").evaluateAll((days) =>
      days.filter((button) => button.scrollWidth > button.clientWidth + 1).map((button) => button.getAttribute("data-date")))).toEqual([]);
  }
  await page.setViewportSize({width: 320, height: 700});
  await day.click();
  await expect(page.locator(".planning-calendar-item")).toContainText("Nómina mensual E2E");
  await expect(page.locator(".planning-calendar-item strong")).toHaveText(/2\.?310,00\s*€/);
  await page.keyboard.press("Escape");
  await expect(day).toBeFocused();
  await page.locator('.planning-calendar-day[data-date="2026-07-12"]').click();
  const detail = page.locator("#planning-calendar-detail-2026-07-12");
  await expect(detail.locator(".planning-calendar-item")).toHaveCount(2);
  await expect(detail).toContainText(/En total, 45,00\s*€ de gastos/);
  await toggleAmounts(page, true);
  await expect(detail).not.toContainText(/45,00|27,00|18,00/);
}));

addPlanningStep("@webkit-only", "Plan conserva la geometría, previsión y teclado en anchos clave de la app", async (page, testInfo) => {
  await page.setViewportSize({width: 320, height: 900});
  await openApp(page, "/?tab=planning");
  await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeVisible();
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  await expect(page.locator('.planning-calendar-day[aria-current="date"]')).toHaveAttribute("data-date", planningFixture.period.as_of);
  await page.locator(".planning-calendar-margin").click();
  await expect(page.getByRole("link", {name: "Revisar objetivo de ahorro"})).toHaveAttribute("href", "#planning-savings-goal");
  // The fixed month has no overdue occurrences or over-budget projections.
  await expect(page.locator(".planning-decisions-section")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(page.locator(".planning-calendar-margin")).toBeFocused();
  await expect(page.locator(".planning-sections a")).toHaveCount(5);
  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({width, height: 900});
    const geometry = await page.evaluate(() => {
      const view = document.querySelector<HTMLElement>(".planning-view");
      const margin = document.querySelector<HTMLElement>(".planning-calendar-margin");
      const grid = document.querySelector<HTMLElement>(".planning-calendar-month");
      const links = document.querySelector<HTMLElement>(".planning-sections");
      const controls = [...document.querySelectorAll<HTMLElement>(".planning-view button, .planning-view input, .planning-view select, .planning-view textarea")]
        .filter((item) => item.getClientRects().length && getComputedStyle(item).visibility !== "hidden")
        .map((item) => ({control: item.getAttribute("aria-label") || item.id || item.className, height: item.getBoundingClientRect().height}));
      return {
        overflow: view ? view.scrollWidth - view.clientWidth : -1,
        hierarchy: Boolean(margin && grid && links && margin.offsetHeight <= 50
          && margin.getBoundingClientRect().bottom <= grid.getBoundingClientRect().top
          && (grid.getBoundingClientRect().bottom <= links.getBoundingClientRect().top
            || grid.getBoundingClientRect().right <= links.getBoundingClientRect().left
            || (view?.dataset.section === "calendar" && links.getBoundingClientRect().bottom <= margin.getBoundingClientRect().top))),
        controls,
        legacyControls: view?.querySelectorAll(".button, .icon-button, .text-button, details, summary, .disclosure-button").length ?? -1,
      };
    });
    expect(geometry.overflow, `overflow at ${width}px`).toBe(0);
    expect(geometry.hierarchy, `section order at ${width}px`).toBe(true);
    expect(geometry.controls.filter(({height}) => height < 44), `touch target at ${width}px`).toEqual([]);
    expect(geometry.legacyControls).toBe(0);

    const calendar = page.getByRole("heading", {name: "Calendario financiero", exact: true});
    await expect(calendar).toBeVisible();
    await expect(page.locator(".planning-calendar-month")).toBeVisible();
    if (width === 320 || width === 1280) {
      await expect(page).toHaveScreenshot(planningSnapshot(width, testInfo), planningScreenshotOptions);
    }
  }

  await page.getByRole("link", {name: /Previsión y liquidez/}).click();
  const panel = page.locator(".planning-liquidity-panel");
  await page.setViewportSize({width: 320, height: 900});
  const change = panel.getByRole("button", {name: "Cambiar cuenta, fechas y escenario"});
  await change.click();
  const filters = panel.getByRole("dialog", {name: "Previsión diaria"});
  await expect(filters.getByLabel("Cuenta de liquidez")).toBeFocused();
  await expect(panel.getByLabel("Desde")).toHaveAttribute("min", "2026-09-08");
  await expect(panel.getByLabel("Desde")).toBeVisible();
  await expect(panel.getByLabel("Hasta")).toBeVisible();
  await expect(filters.locator('input[type="date"]')).toHaveCount(2);
  const dateControlsFit = await filters.evaluate((element) => {
    const card = element.getBoundingClientRect();
    return [...element.querySelectorAll('input[type="date"]')].every((input) => {
      const field = input.getBoundingClientRect();
      return field.left >= card.left && field.right <= card.right && field.height >= 44;
    });
  });
  expect(dateControlsFit).toBe(true);
  await filters.getByRole("button", {name: "Calcular", exact: true}).click();
  await expect(filters).not.toBeVisible();
  await expect(change).toBeFocused();
  for (const width of [320, 390, 1280]) {
    await page.setViewportSize({width, height: 900});
    await expect(panel.getByText(/Primer déficit:/)).toContainText("9 de septiembre de 2026");
    await expect(panel.getByText("Alquiler previsto")).toBeVisible();
    await expect(panel.locator(".planning-liquidity-causes").getByText("Factura médica")).toBeVisible();
    const geometry = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      controls: [...document.querySelectorAll<HTMLElement>(".planning-liquidity-panel input, .planning-liquidity-panel select, .planning-liquidity-panel button")]
        .filter((item) => item.getClientRects().length)
        .map((item) => item.getBoundingClientRect().height),
    }));
    expect(geometry.overflow, `liquidity overflow at ${width}px`).toBe(0);
    expect(geometry.controls.every((height) => height >= 44), `liquidity touch target at ${width}px`).toBe(true);

    if (width === 320) {
      const firstDay = panel.locator(".planning-liquidity-table-wrap tbody tr button").first();
      const showDays = panel.getByRole("button", {name: /Ver detalle diario/});
      const days = panel.getByRole("dialog", {name: "Cierres diarios"});
      await expect(days).toHaveCount(0);
      await showDays.click();
      await expect(days).toBeVisible();
      await expect(days.locator('[aria-pressed="true"]')).toBeFocused();
      await firstDay.click();
      await expect(page).toHaveURL(/liquidity_day=2026-09-08/);
      const date = panel.locator(".planning-liquidity-table-wrap tr").filter({hasText: "Déficit"}).getByRole("button");
      await date.focus();
      await date.press("Enter");
      await expect(date).toHaveAttribute("aria-pressed", "true");
      await expect(panel.getByRole("heading", {name: /Detalle del 9 de septiembre de 2026/i})).toBeVisible();
      await expect(page).toHaveURL(/liquidity_day=2026-09-09/);
      await days.screenshot({path: testInfo.outputPath(`planning-liquidity-${width}.png`)});
      expect(await days.evaluate((dialog) => dialog.scrollWidth - dialog.clientWidth)).toBe(0);
      await page.keyboard.press("Escape");
      await expect(days).toHaveCount(0);
      await expect(showDays).toBeFocused();
    }
  }

});

addPlanningStep("@chromium-only", "Plan conserva sus capturas completas en móvil y escritorio", async (page, testInfo) => {
  await page.setViewportSize({width: 320, height: 900});
  await openApp(page, "/?tab=planning");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  for (const width of [320, 1280]) {
    await page.setViewportSize({width, height: 900});
    await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeVisible();
    await expect(page.locator(".planning-calendar-margin")).toBeVisible();
    await expect(page.locator('.planning-calendar-day[aria-current="date"]')).toHaveAttribute("data-date", planningFixture.period.as_of);
    await expect(page).toHaveScreenshot(planningSnapshot(width, testInfo), planningScreenshotOptions);
  }
});

addPlanningStep("@chromium-only", "Plan conserva escenario y detalle en URL y enlaza a la regla sin filtrar datos sensibles", async (page) => {
  const rule = {
    id: 10,
    name: "Alquiler previsto",
    kind: "expense",
    amount: 20,
    account: planningFixture.accounts.find((item: {id: number}) => item.id === 2),
    category: planningFixture.categories.find((item: {kind: string}) => item.kind === "expense"),
    frequency: "monthly",
    frequency_display: "Mensual",
    day_of_month: 8,
    start_date: "2026-09-08",
    end_date: "",
    notes: "",
    active: true,
    lifecycle: "active",
    affects_selected_month: true,
  };
  await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: {...planningFixture, rules: [rule]}}));
  let liquidityRequests = 0;
  let documentRequests = 0;
  page.on("request", (request) => {if (request.resourceType() === "document") documentRequests += 1;});
  page.on("request", (request) => {if (new URL(request.url()).pathname === "/api/planning/liquidity/") liquidityRequests += 1;});
  await page.setViewportSize({width: 390, height: 844});
  await page.addInitScript(() => window.localStorage.setItem("app.preferences.v1", JSON.stringify({version: 1, theme: "basalt", privacyMode: true})));
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/?tab=planning#planning-forecast");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(page.locator(".app-frame")).toHaveAttribute("data-theme", "basalt");
  await expect(page.locator(".app-frame")).toHaveClass(/is-privacy-mode/);
  const initialDocumentRequests = documentRequests;
  const panel = page.locator(".planning-liquidity-panel");
  expect(liquidityRequests).toBe(0);

  await panel.getByRole("button", {name: "Calcular previsión"}).click();
  await expect(panel.getByText(/Primer déficit:/)).toContainText("9 de septiembre de 2026");
  await expect.poll(() => liquidityRequests).toBe(1);
  await expect(panel.locator(".money").filter({hasText: "•••• €"}).first()).toBeVisible();

  await openCreation(page, "Añadir al plan");
  const chooseBudget = page.getByRole("button", {name: "Presupuesto", exact: true});
  await expect(chooseBudget).toBeFocused();
  await chooseBudget.click();
  await expect(page.getByLabel("Mes", {exact: true})).toBeFocused();
  const budgetDraft = page.locator(".planning-composers form");
  const budgetLimit = budgetDraft.locator('input[name="limit"]');
  await budgetLimit.fill("300");
  await budgetDraft.locator('select[name="category"]').selectOption("3");

  const change = panel.getByRole("button", {name: "Cambiar cuenta, fechas y escenario"});
  await change.click();
  await panel.getByLabel("Cuenta de liquidez").selectOption("2");
  await panel.getByLabel("Desde").fill("2026-09-10");
  await panel.getByLabel("Hasta").fill("2026-10-09");
  await panel.getByLabel("Escenario de liquidez").selectOption("conservador");
  await page.keyboard.press("Escape");
  await expect(change).toBeFocused();
  await expect(panel.locator(".planning-liquidity-summary")).toContainText("Sin ingresos previstos");
  expect(liquidityRequests).toBe(1);
  await panel.getByRole("button", {name: "Actualizar previsión"}).click();
  await expect.poll(() => liquidityRequests).toBe(2);
  await expect(page).toHaveURL(/liquidity_account=2/);
  await expect(page).toHaveURL(/liquidity_from=2026-09-10/);
  await expect(page).toHaveURL(/liquidity_to=2026-10-09/);
  await expect(page).toHaveURL(/liquidity_scenario=conservador/);
  await expect(panel.getByText(/Primer déficit:/)).toContainText("11 de septiembre de 2026");
  await change.click();
  await expect(panel.getByLabel("Desde")).toBeVisible();
  await expect(panel.getByLabel("Desde")).toHaveValue("2026-09-10");
  await expect(panel.getByLabel("Hasta")).toHaveValue("2026-10-09");
  await expect(panel.getByLabel("Hasta")).toHaveAttribute("min", "2026-09-10");
  await expect(panel.getByLabel("Escenario de liquidez")).toHaveValue("conservador");
  await expect(panel.locator("select[aria-label='Escenario de liquidez'] option:checked")).toHaveText("Conservador · Sin ingresos");
  await page.getByRole("button", {name: "Cerrar ajustes de previsión"}).click();
  await expect(change).toBeFocused();
  await expect(panel.locator(".planning-liquidity-causes li")).toHaveCount(3);

  const transactionLink = panel.getByRole("link", {name: "Ver movimientos"}).first();
  const transactionHref = await transactionLink.getAttribute("href");
  expect(transactionHref).toContain("date_from=2026-09-11");
  expect(transactionHref).toContain("account=2");
  expect(transactionHref).not.toContain("Factura");
  expect(transactionHref).not.toContain("200");

  const recurringLink = panel.getByRole("link", {name: "Ver recurrente"}).first();
  const recurringHref = await recurringLink.getAttribute("href");
  expect(recurringHref).toContain("#planning-recurring-10");
  expect(recurringHref).not.toContain("Alquiler");
  await recurringLink.click();
  await expect(page).toHaveURL(/liquidity_scenario=conservador/);
  await expect(page.locator("#planning-recurring-10")).toBeFocused();
  await page.evaluate(() => {location.hash = "planning-forecast";});
  await panel.getByRole("button", {name: /Ver detalle diario/}).click();
  const days = panel.getByRole("dialog", {name: "Cierres diarios"});
  const rent = days.getByRole("listitem").filter({hasText: "Alquiler previsto"}).getByRole("link", {name: "Ver recurrente"});
  await expect(rent).toHaveAttribute("href", recurringHref!);
  await rent.click();
  await expect(days).toHaveCount(0);
  await expect(page.locator("#planning-recurring-10")).toBeFocused();
  await expect.poll(() => documentRequests).toBe(initialDocumentRequests);
  await expect(budgetLimit).toHaveValue("300");
});

for (const viewport of [{label: "móvil", width: 390, height: 844}, {label: "escritorio", width: 1440, height: 900}]) {
  addPlanningStep("@webkit-only", `Plan conserva objetivo, foco y posición al separar escritura y refresco en ${viewport.label}`, async (page, testInfo) => {
    await page.setViewportSize({width: viewport.width, height: viewport.height});

    let marginReads = 0;
    let goalWrites = 0;
    let failNextMarginRefresh = false;
    let submittedGoal: Record<string, unknown> = {};
    let persistedGoal = {...planningFixture.goal};
    await page.route(/\/api\/planning\/\?month=/, async (route) => {
      if (failNextMarginRefresh) {
        failNextMarginRefresh = false;
        marginReads += 1;
        await route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "No se pudo actualizar el margen."})});
        return;
      }
      if (goalWrites > 0) marginReads += 1;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({...planningFixture, goal: persistedGoal})});
    });
    await page.route("**/api/settings/savings-goal/", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      goalWrites += 1;
      submittedGoal = route.request().postDataJSON() as Record<string, unknown>;
      if (goalWrites === 1) {
        await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "Objetivo de prueba rechazado."})});
        return;
      }
      persistedGoal = {...persistedGoal, ...submittedGoal};
      failNextMarginRefresh = true;
      await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, goal: {...planningFixture.goal, ...submittedGoal}})});
    });

    await openApp(page, "/?tab=planning#planning-savings");
    const goal = page.locator(".planning-savings-goal");
    await openSavingsGoal(page);
    const percentage = goal.getByLabel("Porcentaje");
    const save = goal.getByRole("button", {name: "Guardar objetivo"});
    await expect(goal).toBeVisible();
    await percentage.fill("25");
    await save.scrollIntoViewIfNeeded();
    await save.focus();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await save.press("Enter");
    await expect(page.getByRole("alert")).toContainText("Objetivo de prueba rechazado.");
    await expect(percentage).toHaveValue("25");
    await expect(save).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect(goalWrites).toBe(1);

    await save.press("Enter");
    await expect(page.getByText("Objetivo guardado; margen pendiente de actualizar.")).toBeVisible();
    await expect(percentage).toBeDisabled();
    const retryMargin = goal.getByRole("button", {name: "Reintentar actualización del margen"});
    await expect(retryMargin).toBeVisible();
    await expect(retryMargin).toBeFocused();
    await expect.poll(() => marginReads).toBe(1);
    expect(submittedGoal).toMatchObject({percentage: "25"});
    expect(goalWrites).toBe(2);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    await retryMargin.click();
    await expect(page.getByText("Objetivo guardado y margen actualizado.")).toBeVisible();
    await expect(goal.getByRole("dialog")).toHaveCount(0);
    await expect.poll(() => goal.ariaSnapshot()).toMatch(/Activo · 2\s*5 %/);
    await expect(page.getByRole("button", {name: "Editar objetivo de ahorro"})).toBeFocused();
    await expect.poll(() => marginReads).toBe(2);
    expect(goalWrites).toBe(2);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth)).toBe(true);
    await page.screenshot({path: testInfo.outputPath(`planning-savings-goal-${viewport.width}.png`), fullPage: true});
  });
}

addPlanningStep("@webkit-only", "M20 prepara una reserva anual desde un gasto recurrente y adapta su cuota en móvil", async (page, testInfo) => {
  const fixture = structuredClone(planningFixture);
  const annualRule = {
    id: 42,
    name: "Seguro de vivienda",
    kind: "expense",
    amount: 900,
    account: {id: 1, name: "Cuenta de gastos"},
    category: {id: 2, name: "Seguros", display_name: "Seguros", active: true, kind: "expense"},
    frequency: "yearly",
    frequency_display: "Anual",
    day_of_month: 8,
    start_date: "2026-06-08",
    end_date: "",
    notes: "",
    active: true,
    lifecycle: "active",
    affects_selected_month: false,
  };
  const secondAnnualRule = {...annualRule, id: 43, name: "Seguro médico"};
  fixture.rules = [...fixture.rules, annualRule, secondAnnualRule];
  fixture.savings_objectives.items = [];
  const prepared = {
    id: 92,
    name: annualRule.name,
    target_amount: 900,
    target_date: "2027-06-08",
    priority: 2,
    assigned_amount: 0,
    remaining_amount: 900,
    archived: false,
    achieved: false,
    revision: 0,
    recurring_rule_id: annualRule.id,
    annual_reserve: {
      rule_id: annualRule.id,
      rule_name: annualRule.name,
      status: "active",
      due_date: "2027-06-08",
      months_remaining: 8,
      remaining_amount: 900,
      monthly_amount: 112.5,
    },
  };
  const preparedSecond = {...prepared, id: 93, name: secondAnnualRule.name, recurring_rule_id: secondAnnualRule.id, annual_reserve: {...prepared.annual_reserve, rule_id: secondAnnualRule.id, rule_name: secondAnnualRule.name}};
  const secondPost = heldRequest();
  await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: fixture}));
  await page.route("**/api/planning/savings-objectives/", async (route) => {
    if (route.request().method() !== "POST") return route.continue();
    const payload = route.request().postDataJSON() as {recurring_rule_id: number; idempotency_key: string};
    expect([annualRule.id, secondAnnualRule.id]).toContain(payload.recurring_rule_id);
    expect(payload.idempotency_key).toMatch(/[0-9a-f-]{36}/);
    const created = payload.recurring_rule_id === annualRule.id ? prepared : preparedSecond;
    if (payload.recurring_rule_id === secondAnnualRule.id) {
      secondPost.markStarted();
      await secondPost.gate;
    }
    fixture.savings_objectives.items = [...fixture.savings_objectives.items, created];
    await route.fulfill({
      status: 201,
      contentType: "application/json",
      body: JSON.stringify({ok: true, created: true, objective: created, summary: fixture.savings_objectives.summary}),
    });
  });
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=planning#planning-savings");
  const panel = page.locator(".planning-savings-objectives");
  await expect(panel).toBeVisible();
  const prepareButton = panel.getByRole("button", {name: "Preparar reserva anual", exact: true}).first();
  await prepareButton.focus();
  await prepareButton.press("Enter");
  const row = panel.locator(".planning-objective-row").filter({hasText: "Seguro de vivienda"});
  await expect(row).toContainText("Ahorro sugerido");
  await expect(row).toContainText("112,50");
  await row.getByRole("dialog").screenshot({path: testInfo.outputPath("m20-reserve-mobile.png")});
  await expect(page.getByRole("status")).toContainText("Reserva anual preparada");
  const assignedInput = row.getByLabel("Importe asignado");
  await expect(assignedInput).toBeFocused();
  await row.getByRole("button", {name: "Cerrar meta"}).click();
  await expect(row.getByRole("button", {name: "Gestionar meta Seguro de vivienda"})).toBeFocused();

  const secondButton = panel.getByRole("button", {name: "Preparar reserva anual", exact: true});
  await secondButton.focus();
  const createGoal = panel.getByRole("button", {name: "Añadir meta"});
  try {
    await secondButton.press("Enter");
    await secondPost.started;
    await createGoal.focus();
  } finally {
    secondPost.release();
  }
  const secondRow = panel.locator(".planning-objective-row").filter({hasText: "Seguro médico"});
  await expect(secondRow).toBeVisible();
  await expect(createGoal).toBeFocused();
  for (const width of [320, 390, 393, 768, 1280]) {
    await page.setViewportSize({width, height: 900});
    const geometry = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      controls: [...document.querySelectorAll<HTMLElement>(".planning-savings-objectives button, .planning-savings-objectives input, .planning-savings-objectives select")]
        .filter((item) => item.getClientRects().length)
        .map((item) => item.getBoundingClientRect().height),
    }));
    expect(geometry.overflow).toBe(0);
    expect(geometry.controls.every((height) => height >= 44)).toBe(true);
  }
});

addPlanningStep("@webkit-only", "M19 conserva geometría móvil, teclado y privacidad en metas por propósito", async (page) => {
  const fixture = structuredClone(planningFixture);
  fixture.margin = {expected_income: 1500, confirmed_expense: 600, pending_recurring: 150, savings_goal: 300, available: 450};
  fixture.savings_objectives.items = [{
    id: 91,
    name: "Fondo de emergencia familiar",
    target_amount: 9500,
    target_date: "2027-12-01",
    priority: 1,
    assigned_amount: 1250,
    remaining_amount: 8250,
    archived: false,
    achieved: false,
    revision: 0,
  }];
  fixture.savings_objectives.summary = {
    ledger_balance: 5000,
    eligible_balance: 5000,
    assigned_total: 1250,
    free_to_assign: 3750,
    overallocated: false,
    overallocated_by: 0,
    confirmation_token: "fixture-confirmation-token",
  };
  await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: fixture}));
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page, "/?tab=planning#planning-savings");
  await page.locator(".planning-calendar-margin").click();
  const bar = page.locator(".planning-margin-bar");
  await expect(bar).toBeVisible();
  await expect(bar.locator("span")).toHaveCount(4);
  const label = page.locator('.planning-margin-breakdown [data-item="available"] dt');
  expect(await label.evaluate((node) => node.getBoundingClientRect().height / parseFloat(getComputedStyle(node).lineHeight))).toBeLessThan(1.5);
  const widths = await bar.locator("span").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().width));
  expect(Math.min(...widths)).toBeGreaterThan(0);
  for (const [index, ratio] of [4, 1, 2, 3].entries()) expect(Math.abs(widths[index] - widths[1] * ratio)).toBeLessThan(1);
  await expect(page.locator(".planning-margin-breakdown")).toContainText("Ingresos esperados, incluidos pendientes");
  await page.keyboard.press("Escape");
  const panel = page.locator(".planning-savings-objectives");
  const row = panel.locator(".planning-objective-row");
  await expect(row.getByRole("heading", {name: "Fondo de emergencia familiar"})).toBeVisible();
  const manage = row.getByRole("button", {name: "Gestionar meta Fondo de emergencia familiar"});
  const management = row.getByRole("dialog", {name: "Gestionar meta Fondo de emergencia familiar"});
  await expect(manage).toHaveAttribute("aria-haspopup", "dialog");
  await expect(management).toHaveCount(0);
  await expect(row.getByLabel("Importe asignado")).toHaveCount(0);
  await manage.press("Enter");
  await expect(management).toBeVisible();
  await expect(row.getByLabel("Importe asignado")).toBeFocused();
  await expect(row.getByLabel("Importe asignado")).toBeVisible();

  for (const width of [320, 390, 768, 1280]) {
    await page.setViewportSize({width, height: 900});
    const geometry = await page.evaluate(() => {
      const panel = document.querySelector<HTMLElement>(".planning-view .planning-savings-objectives")!;
      const row = document.querySelector<HTMLElement>(".planning-objective-row")!;
      const panelRect = panel.getBoundingClientRect();
      const rowRect = row.getBoundingClientRect();
      return {
        documentWidth: document.documentElement.scrollWidth,
        panelLeft: panelRect.left,
        panelRight: panelRect.right,
        rowLeft: rowRect.left,
        rowRight: rowRect.right,
      };
    });
    expect(geometry.documentWidth).toBeLessThanOrEqual(width + 1);
    expect(geometry.panelLeft).toBeGreaterThanOrEqual(0);
    expect(geometry.panelRight).toBeLessThanOrEqual(width + 1);
    expect(geometry.rowLeft).toBeGreaterThanOrEqual(0);
    expect(geometry.rowRight).toBeLessThanOrEqual(width + 1);
  }

  await page.setViewportSize({width: 390, height: 844});
  await management.getByRole("button", {name: "Cerrar meta"}).click();
  await expect(manage).toBeFocused();
  const create = panel.getByRole("button", {name: "Añadir meta"});
  await create.focus();
  await create.press("Enter");
  const createDialog = panel.getByRole("dialog", {name: "Añadir meta"});
  await expect(createDialog.getByLabel("Nombre de la meta")).toBeVisible();
  await expect(createDialog.getByLabel("Nombre de la meta")).toBeFocused();
  await createDialog.getByLabel("Nombre de la meta").fill("Reserva familiar");
  await createDialog.getByRole("button", {name: "Cerrar creación de meta"}).click();
  await expect(create).toBeFocused();
  await toggleAmounts(page, true);
  await page.locator(".planning-calendar-margin").click();
  await expect(page.locator(".planning-margin-bar")).toHaveCount(0);
  await expect(page.locator(".planning-margin-breakdown .money").first()).toHaveText("•••• €");
  await page.keyboard.press("Escape");
  await expect(page.locator(".planning-calendar-margin strong")).toHaveText("•••• €");
  await expect(manage.locator(".money .ui-money-amount")).toHaveText("•••• €");
  await create.click();
  await expect(createDialog.getByLabel("Nombre de la meta")).toHaveValue("Reserva familiar");
  await expect.poll(() => createDialog.locator("input.money-input").evaluate((input) => getComputedStyle(input).getPropertyValue("-webkit-text-security"))).toBe("disc");
  await page.keyboard.press("Escape");
  await manage.click();
  await expect(row.locator(".planning-objective-facts .money").first()).toHaveText("•••• €");
  await expect.poll(() => row.locator("input.money-input").evaluate((input) => getComputedStyle(input).getPropertyValue("-webkit-text-security"))).toBe("disc");
});

addPlanningStep("@chromium-only", "el margen pendiente respeta el borrado del mismo mes sin guardar el plan en localStorage si falla la revalidación", async (page) => {
  const beforeDelete = structuredClone(planningFixture);
  const afterDelete = structuredClone(planningFixture);
  const staleMargin = structuredClone(planningFixture);
  const category = beforeDelete.categories.find((item: {id: number}) => item.id === 3)!;
  const budget = {id: 42, month: beforeDelete.period.month, category, limit: 300};
  beforeDelete.budgets = [budget];
  beforeDelete.budget_progress = [{id: 42, category, limit: 300, spent: 20, remaining: 280, percent: 6.7, actual_percent: 6.7, projected_percent: 8, pace: "normal"}];
  afterDelete.goal.percentage = 25;
  afterDelete.margin.available = 4321.09;
  staleMargin.goal.percentage = 25;
  staleMargin.budgets = [budget];
  staleMargin.budget_progress = beforeDelete.budget_progress;
  staleMargin.margin.available = 1234.56;
  let goalWrites = 0;
  let budgetDeletes = 0;
  let readsAfterDelete = 0;
  let prepares = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/planning/prepare/") prepares += 1;
  });
  const marginRead = heldRequest();
  let heldMarginRead = false;

  await page.route(/\/api\/planning\/\?month=/, async (route) => {
    if (goalWrites && !budgetDeletes && !heldMarginRead) {
      heldMarginRead = true;
      marginRead.markStarted();
      await marginRead.gate;
      return route.fulfill({json: staleMargin});
    }
    if (budgetDeletes) {
      readsAfterDelete += 1;
      if (readsAfterDelete === 2) {
        return route.fulfill({status: 404, json: {error: "No se pudo revalidar el plan."}});
      }
    }
    await route.fulfill({json: budgetDeletes ? afterDelete : beforeDelete});
  });
  await page.route("**/api/settings/savings-goal/", async (route) => {
    if (route.request().method() !== "PUT") return route.continue();
    goalWrites += 1;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, goal: afterDelete.goal})});
  });
  await page.route("**/api/budgets/42/", async (route) => {
    if (route.request().method() !== "DELETE") return route.continue();
    budgetDeletes += 1;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Presupuesto eliminado."})});
  });

  try {
    await openApp(page, "/?tab=planning#planning-budgets");
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    await expect(page.getByRole("button", {name: "Eliminar presupuesto Comida E2E"})).toBeVisible();
    const goal = page.locator(".planning-savings-goal");
    await page.evaluate(() => {location.hash = "planning-savings";});
    await openSavingsGoal(page);
    await page.getByLabel("Porcentaje").fill("25");
    await page.getByRole("button", {name: "Guardar objetivo"}).press("Enter");
    await marginRead.started;
    await goal.getByRole("button", {name: "Cerrar objetivo de ahorro"}).click();
    await expect(goal.getByRole("dialog")).toHaveCount(0);

    await page.evaluate(() => {location.hash = "planning-budgets";});
    await page.getByRole("button", {name: "Eliminar presupuesto Comida E2E"}).press("Enter");
    const dialog = page.getByRole("dialog", {name: /Eliminar el presupuesto de Comida E2E/});
    await expect(dialog).toBeVisible();
    await dialog.getByRole("button", {name: "Eliminar presupuesto", exact: true}).press("Enter");
    await expect.poll(() => budgetDeletes).toBe(1);
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    await expect(page.getByText("Presupuesto eliminado.", {exact: true})).toBeVisible();
    await expect(page.locator("#planning-budget-42")).toHaveCount(0);
    await expect(page.locator(".planning-calendar-margin strong")).toHaveText(/4\.?321,09\s*€/);

    expect(readsAfterDelete).toBe(1);
    const preparesBeforeRelease = prepares;
    const revalidation = page.waitForResponse((response) =>
      /\/api\/planning\/\?month=/.test(response.url()) && response.status() === 404);
    marginRead.release();
    await revalidation;
    await expect(page.getByText("Objetivo guardado y margen actualizado.", {exact: true})).toBeVisible();
    await expect(page.getByText("No se pudo revalidar el plan. Se mantienen los últimos datos cargados.", {exact: true})).toHaveCount(0);
    await expect(page.locator("#planning-budget-42")).toHaveCount(0);
    await expect(page.locator(".planning-calendar-margin strong")).toHaveText(/4\.?321,09\s*€/);
    await expect(goal.getByRole("dialog")).toHaveCount(0);
    await page.evaluate(() => {location.hash = "planning-savings";});
    await expect.poll(() => goal.ariaSnapshot()).toMatch(/Activo · 2\s*5 %/);
    expect(readsAfterDelete).toBe(2);
    expect(prepares).toBe(preparesBeforeRelease);
    expect(await page.evaluate(() => Object.keys(localStorage).filter((key) =>
      key.startsWith("miscuentas.api./api/planning/")))).toEqual([]);
    expect(goalWrites).toBe(1);
    expect(budgetDeletes).toBe(1);
  } finally {
    marginRead.release();
  }
});

addPlanningStep("@chromium-only", "la confirmación de presupuesto retiene foco mientras espera en móvil", async (page) => {
  const planningWithBudget = structuredClone(planningFixture);
  const category = planningWithBudget.categories.find((candidate: {id: number}) => candidate.id === 3)!;
  planningWithBudget.budgets = [{id: 42, month: planningWithBudget.period.month, category, limit: 300}];
  planningWithBudget.budget_progress = [{
    id: 42,
    category,
    limit: 300,
    spent: 20,
    remaining: 280,
    percent: 6.7,
    actual_percent: 6.7,
    projected_percent: 8,
    pace: "normal",
  }];
  await page.setViewportSize({width: 390, height: 700});
  await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: planningWithBudget}));

  const deletion = heldRequest();
  await page.route("**/api/budgets/42/", async (route) => {
    if (route.request().method() !== "DELETE") {
      await route.continue();
      return;
    }
    deletion.markStarted();
    await deletion.gate;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Presupuesto eliminado."})});
  });

  try {
    await openApp(page, "/?tab=planning#planning-budgets");
    const deleteBudget = page.getByRole("button", {name: "Eliminar presupuesto Comida E2E"});
    await deleteBudget.scrollIntoViewIfNeeded();
    await deleteBudget.focus();
    const deleteBudgetTop = (await deleteBudget.boundingBox())?.y;
    expect(deleteBudgetTop).not.toBeUndefined();
    await deleteBudget.press("Enter");
    const dialog = page.getByRole("dialog", {name: /Eliminar el presupuesto de Comida E2E/});
    await expect(dialog).toBeVisible();
    const cancel = dialog.getByRole("button", {name: "Cancelar"});
    const confirm = dialog.locator(".confirm-dialog-actions .ui-button--danger");
    await expect(cancel).toBeFocused();
    await cancel.press("Tab");
    await expect(confirm).toBeFocused();
    await expect(confirm).toHaveAccessibleName("Eliminar presupuesto");
    const scrollBefore = await page.evaluate(() => window.scrollY);
    await confirm.press("Enter");
    await deletion.started;
    await expect(confirm).toHaveAccessibleName("Aplicando…");
    await expectBusyButtonFocused(confirm);
    await expect(cancel).toBeDisabled();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    deletion.release();
    await expect(dialog).toHaveCount(0);
    await expect(deleteBudget).toBeFocused();
    await expect(page.getByRole("status").filter({hasText: "Presupuesto eliminado."})).toBeVisible();
    await expect.poll(async () => Math.abs((await deleteBudget.boundingBox())!.y - deleteBudgetTop!)).toBeLessThanOrEqual(0.5);
  } finally {
    deletion.release();
  }
});

for (const {viewport, reducedMotion, kind} of [
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: false, kind: "budget"},
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: true, kind: "occurrence"},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: true, kind: "budget"},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: false, kind: "occurrence"},
] as const) {
    addPlanningStep("@webkit-only", `G12-J4 Plan mantiene foco al eliminar la última ${kind} en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});

      let currentPlanning = structuredClone(planningFixture);
      const account = currentPlanning.accounts.find((item: {id: number}) => item.id === 1);
      const category = currentPlanning.categories.find((item: {id: number}) => item.id === 3);
      const budget = {id: 42, month: currentPlanning.period.month, category, limit: 300};
      const progress = {
        id: 42,
        category,
        limit: 300,
        spent: 20,
        remaining: 280,
        percent: 6.7,
        actual_percent: 6.7,
        projected_percent: 8,
        pace: "normal",
      };
      const supportRule = {
        id: 77,
        name: "Recurrente pausado E2E",
        kind: "expense",
        amount: 50,
        account,
        category,
        frequency: "monthly",
        frequency_display: "Mensual",
        day_of_month: 12,
        start_date: "2026-09-08",
        end_date: "",
        notes: "",
        active: false,
        lifecycle: "paused",
        affects_selected_month: false,
      };
      currentPlanning.budgets = [budget];
      currentPlanning.budget_progress = [progress];
      currentPlanning.rules = [supportRule];
      currentPlanning.occurrences = [{
        id: 9031,
        amount: 125,
        due_date: "2026-09-15",
        status: "pending",
        status_display: "Pendiente",
        rule: {...supportRule, id: 78, name: "Suscripción E2E", active: true, lifecycle: "active"},
      }];
      await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: currentPlanning}));

      const attempts = {budget: 0, occurrence: 0};
      const budgetFailure = heldRequest();
      const occurrenceFailure = heldRequest();

      await page.route("**/api/budgets/42/", async (route) => {
        if (route.request().method() !== "DELETE") {
          await route.continue();
          return;
        }
        attempts.budget += 1;
        if (attempts.budget === 1) {
          budgetFailure.markStarted();
          await budgetFailure.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "No se pudo eliminar el presupuesto de prueba."})});
          return;
        }
        currentPlanning.budgets = [];
        currentPlanning.budget_progress = [];
        await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Presupuesto eliminado."})});
      });
      await page.route("**/api/occurrences/9031/skip/", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        attempts.occurrence += 1;
        if (attempts.occurrence === 1) {
          occurrenceFailure.markStarted();
          await occurrenceFailure.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "No se pudo omitir la previsión de prueba."})});
          return;
        }
        currentPlanning.occurrences = [];
        await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, message: "Previsión omitida."})});
      });

      const startEmptyStateProbe = async (id: string) => page.evaluate((emptyId) => {
        const samples: number[] = [];
        const probeWindow = window as Window & {__planningEmptyHeightProbe?: {id: string; samples: number[]}};
        const probe = {id: emptyId, samples};
        probeWindow.__planningEmptyHeightProbe = probe;
        let transitionStartedAt: number | null = null;
        const sample = () => {
          const empty = document.getElementById(emptyId);
          if (empty) samples.push(empty.getBoundingClientRect().height);
          if (transitionStartedAt !== null && performance.now() - transitionStartedAt < 1_000) requestAnimationFrame(sample);
        };
        const start = (empty: HTMLElement) => {
          if (transitionStartedAt !== null) return;
          transitionStartedAt = performance.now();
          samples.push(empty.getBoundingClientRect().height);
          observer.disconnect();
          requestAnimationFrame(sample);
        };
        const observer = new MutationObserver(() => {
          const empty = document.getElementById(emptyId);
          if (empty) start(empty);
        });
        observer.observe(document.body, {childList: true, subtree: true});
        const existing = document.getElementById(emptyId);
        if (existing) start(existing);
      }, id);
      const measureEmptyState = async (id: string) => page.evaluate((emptyId) => {
        const empty = document.getElementById(emptyId);
        const height = empty?.getBoundingClientRect().height ?? 0;
        const style = empty ? getComputedStyle(empty) : null;
        const borderHeight = style ? Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth) : 0;
        const probe = (window as Window & {__planningEmptyHeightProbe?: {id: string; samples: number[]}}).__planningEmptyHeightProbe;
        const intermediate = probe?.id === emptyId ? probe.samples.filter((sample) => sample > 1 && sample < height - borderHeight - 1) : [];
        return {
          height,
          sampleCount: probe?.id === emptyId ? probe.samples.length : 0,
          intermediateRange: intermediate.length ? Math.max(...intermediate) - Math.min(...intermediate) : 0,
        };
      }, id);

      const removeLastRow = async (kind: "budget" | "occurrence") => {
        const isBudget = kind === "budget";
        const opener = isBudget
          ? page.getByRole("button", {name: "Eliminar presupuesto Comida E2E"})
          : page.locator("#planning-occurrences").getByRole("button", {name: "Omitir", exact: true});
        const dialogName = isBudget
          ? /Eliminar el presupuesto de Comida E2E/
          : /Omitir la previsión «Suscripción E2E»/;
        const confirmName = isBudget ? "Eliminar presupuesto" : "Omitir previsión";
        const failure = isBudget ? budgetFailure : occurrenceFailure;
        await opener.scrollIntoViewIfNeeded();
        await opener.focus();
        const panelId = isBudget ? "planning-budgets" : "planning-occurrences";
        const panelHeading = page.locator(`#${panelId}`).getByRole("heading");
        const panelHeadingTop = (await panelHeading.boundingBox())?.y ?? 0;
        const scrollBefore = await page.evaluate(() => window.scrollY);
        await opener.press("Enter");
        const dialog = page.getByRole("dialog", {name: dialogName});
        await expect(dialog).toBeVisible();
        const cancel = dialog.getByRole("button", {name: "Cancelar"});
        const confirm = dialog.locator(".confirm-dialog-actions .ui-button--danger");
        await expect(cancel).toBeFocused();
        await cancel.press("Tab");
        await expect(confirm).toBeFocused();
        await confirm.press("Enter");
        await failure.started;
        await expect(confirm).toHaveAccessibleName("Aplicando…");
        await expectBusyButtonFocused(confirm);
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        await confirm.press("Enter");
        await expect.poll(() => attempts[kind]).toBe(1);
        failure.release();

        const errorText = isBudget ? "No se pudo eliminar el presupuesto de prueba." : "No se pudo omitir la previsión de prueba.";
        await expect(page.getByRole("alert").filter({hasText: errorText})).toBeVisible();
        await expect(dialog).toHaveCount(0);
        await expect(opener).toBeFocused();
        await expect(opener).toBeVisible();

        await startEmptyStateProbe(isBudget ? "planning-budgets-empty" : "planning-occurrences-empty");
        await opener.press("Enter");
        const retryDialog = page.getByRole("dialog", {name: dialogName});
        await expect(retryDialog).toBeVisible();
        const retryConfirm = retryDialog.getByRole("button", {name: confirmName});
        const moveFocusAfterDialogClose = isBudget && viewport.label === "móvil" && !reducedMotion;
        if (moveFocusAfterDialogClose) await page.evaluate(() => {
          const observer = new MutationObserver((records) => {
            const dialogWasRemoved = records.some((record) => Array.from(record.removedNodes).some((node) =>
              node instanceof Element && (node.matches('[role="dialog"][aria-modal="true"]') || node.querySelector('[role="dialog"][aria-modal="true"]'))));
            if (!dialogWasRemoved) return;
            observer.disconnect();
            window.requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".planning-month-control input")?.focus({preventScroll: true}));
          });
          observer.observe(document.body, {childList: true, subtree: true});
        });
        await retryConfirm.press("Enter");
        await expect.poll(() => attempts[kind]).toBe(2);
        const emptyStateId = isBudget ? "planning-budgets-empty" : "planning-occurrences-empty";
        const emptyState = page.locator(`#${emptyStateId}`);
        await expect(emptyState).toBeVisible();
        await expect(retryDialog).toHaveCount(0);
        await expect(page.getByRole("status")).toContainText(isBudget ? "Presupuesto eliminado." : "Previsión omitida.");
        await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

        // Empty states have no action button; focus moves to the next surviving row action.
        const focusTarget = isBudget
          ? page.locator("#planning-occurrences").getByRole("button", {name: "Omitir", exact: true}).first()
          : page.locator("#planning-recurring-rules").getByRole("button", {name: "Editar", exact: true}).first();
        if (moveFocusAfterDialogClose) {
          const monthSelector = page.getByLabel("Mes del plan");
          await expect(monthSelector).toBeFocused();
          await expect(focusTarget).not.toBeFocused();
        } else {
          await expect(focusTarget).toBeFocused();
          await expect(focusTarget).toBeInViewport();
        }
        if (!moveFocusAfterDialogClose) expect(Math.abs(((await panelHeading.boundingBox())?.y ?? 0) - panelHeadingTop)).toBeLessThan(1);
        await expect.poll(() => emptyState.evaluate((empty) => {
          const style = getComputedStyle(empty);
          const borderHeight = Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);
          return Math.abs(empty.getBoundingClientRect().height - empty.scrollHeight - borderHeight);
        })).toBeLessThan(1);
        const motion = await measureEmptyState(emptyStateId);
        expect(motion.height).toBeGreaterThan(10);
        expect(motion.sampleCount).toBeGreaterThan(1);
        if (reducedMotion) expect(motion.intermediateRange).toBeLessThan(1);
        else expect(motion.intermediateRange, `Observed ${motion.sampleCount} heights`).toBeGreaterThan(1);
      };

      try {
        await openApp(page, "/?tab=planning#planning-tracking-title");
        await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
        await removeLastRow(kind);
      } finally {
        budgetFailure.release();
        occurrenceFailure.release();
      }
    });
}

for (const {viewport, reducedMotion, kind} of [
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: false, kind: "budget"},
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: true, kind: "recurring"},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: true, kind: "budget"},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: false, kind: "recurring"},
] as const) {
    addPlanningStep("@webkit-only", `G12-J2 Plan conserva el ${kind} y el viewport al guardar en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});

      let currentPlanning = structuredClone(planningFixture);
      await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: currentPlanning}));

      const attempts = {budget: 0, recurring: 0};
      const budgetFailure = heldRequest();
      const recurringFailure = heldRequest();
      const resultIds = {budget: 910, recurring: 911};

      await page.route("**/api/budgets/", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        attempts.budget += 1;
        if (attempts.budget === 1) {
          budgetFailure.markStarted();
          await budgetFailure.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "No se pudo guardar el presupuesto de prueba."})});
          return;
        }
        const input = route.request().postDataJSON() as Record<string, unknown>;
        const category = currentPlanning.categories.find((item: {id: number}) => item.id === Number(input.category));
        const budget = {id: resultIds.budget, month: String(input.month), category, limit: Number(input.limit)};
        currentPlanning.budgets = [...currentPlanning.budgets, budget];
        currentPlanning.budget_progress = [...currentPlanning.budget_progress, {
          id: resultIds.budget,
          category,
          limit: Number(input.limit),
          spent: 0,
          remaining: Number(input.limit),
          percent: 0,
          actual_percent: 0,
          projected_percent: 0,
          pace: "normal",
        }];
        await route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({ok: true, budget})});
      });

      await page.route("**/api/recurring-rules/", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        attempts.recurring += 1;
        if (attempts.recurring === 1) {
          recurringFailure.markStarted();
          await recurringFailure.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "No se pudo guardar el recurrente de prueba."})});
          return;
        }
        const input = route.request().postDataJSON() as Record<string, unknown>;
        const account = currentPlanning.accounts.find((item: {id: number}) => item.id === Number(input.account));
        const category = currentPlanning.categories.find((item: {id: number}) => item.id === Number(input.category));
        const rule = {
          id: resultIds.recurring,
          name: String(input.name),
          kind: String(input.kind),
          amount: Number(input.amount),
          account,
          category,
          frequency: String(input.frequency),
          frequency_display: input.frequency === "yearly" ? "Anual" : "Mensual",
          day_of_month: Number(input.day_of_month),
          start_date: String(input.start_date),
          end_date: String(input.end_date || ""),
          notes: String(input.notes || ""),
          active: true,
          lifecycle: "active",
          affects_selected_month: true,
        };
        currentPlanning.rules = [...currentPlanning.rules, rule];
        await route.fulfill({status: 201, contentType: "application/json", body: JSON.stringify({ok: true, rule})});
      });

      const runComposer = async (kind: "budget" | "recurring") => {
        if (kind === "budget") {
          await page.getByRole("button", {name: "Nuevo presupuesto", exact: true}).click();
          const form = page.locator(".planning-composers form");
          const limit = form.locator('input[name="limit"]');
          await limit.fill("300");
          await expect(limit).toHaveValue("300");
          await form.locator('select[name="category"]').selectOption("3");
          await expect(limit).toHaveValue("300");
        } else {
          await page.getByRole("button", {name: "Nuevo recurrente", exact: true}).click();
          const form = page.locator(".planning-composers form");
          await form.locator('input[name="name"]').fill("Internet mensual E2E");
          await form.locator('input[name="amount"]').fill("42");
          await form.locator('select[name="account"]').selectOption("1");
          await form.locator('select[name="category"]').selectOption("3");
          await form.locator('input[name="day_of_month"]').fill("8");
          await form.locator('input[name="start_date"]').fill("2026-09-08");
        }
        const form = page.locator(".planning-composers form");
        const submit = form.getByRole("button", {name: kind === "budget" ? /Guardar presupuesto|Guardando…/ : /Guardar recurrente|Guardando…/});
        await submit.scrollIntoViewIfNeeded();
        await submit.focus();
        await expect(submit).toBeInViewport({ratio: 0.98});
        const scrollBefore = await page.evaluate(() => window.scrollY);
        await submit.press("Enter");
        const gate = kind === "budget" ? budgetFailure : recurringFailure;
        await gate.started;
        await expect(submit).toBeFocused();
        await expect(submit).toHaveAttribute("aria-disabled", "true");
        await expect(submit).toHaveAttribute("aria-busy", "true");
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        await submit.press("Enter");
        await expect.poll(() => attempts[kind]).toBe(1);

        gate.release();
        await expect(page.getByRole("alert").filter({hasText: `No se pudo guardar el ${kind === "budget" ? "presupuesto" : "recurrente"} de prueba.`})).toBeVisible();
        await expect(submit).toBeFocused();
        if (kind === "budget") {
          await expect(form.locator('input[name="limit"]')).toHaveValue("300");
          await expect(form.locator('select[name="category"]')).toHaveValue("3");
        } else {
          await expect(form.locator('input[name="name"]')).toHaveValue("Internet mensual E2E");
          await expect(form.locator('input[name="amount"]')).toHaveValue("42");
        }

        const resultSelector = `#planning-${kind}-${resultIds[kind]}`;
        const heightProbe = await startResultHeightProbe(page, resultSelector);
        await submit.press("Enter");
        await expect.poll(() => attempts[kind]).toBe(2);
        const successMessage = kind === "budget" ? "Presupuesto guardado." : "Recurrente guardado.";
        await expect(page.getByRole("status")).toContainText(successMessage);
        await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
        const savedResult = page.locator(resultSelector);
        await expect(savedResult).toBeVisible();
        await expect(savedResult).toBeFocused();
        await expect(savedResult).toBeInViewport();
        const scrollYBeforeFinalLayout = await page.evaluate(() => window.scrollY);
        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect.poll(() => savedResult.evaluate((row) => {
          const style = getComputedStyle(row);
          const borderHeight = Number.parseFloat(style.borderTopWidth) + Number.parseFloat(style.borderBottomWidth);
          return Math.abs(row.getBoundingClientRect().height - row.scrollHeight - borderHeight);
        })).toBeLessThan(1);

        const motion = await heightProbe.evaluate((measure) => measure());
        expect(motion.sampleCount).toBeGreaterThan(1);
        expect(motion.height).toBeGreaterThan(10);
        expect(await page.evaluate(() => window.scrollY)).toBe(scrollYBeforeFinalLayout);
        if (reducedMotion) expect(motion.intermediateRange).toBeLessThan(1);
        else expect(motion.intermediateRange).toBeGreaterThan(10);
      };

      try {
        await openApp(page, "/?tab=planning#planning-tracking-title");
        await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
        await runComposer(kind);
      } finally {
        budgetFailure.release();
        recurringFailure.release();
      }
    });
}

addPlanningStep("@webkit-only", "el detalle de un día vacío conserva foco y scroll con movimiento reducido en móvil y escritorio", async (page) => {
  await page.emulateMedia({reducedMotion: "reduce"});
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=planning");
  for (const viewport of [{width: 390, height: 700}, {width: 1280, height: 480}]) {
    await page.setViewportSize({width: viewport.width, height: viewport.height});
    const day = page.locator(".planning-calendar-day:not(.outside-month):not(.has-amounts)").last();
    await expect(day).toBeVisible();
    await day.scrollIntoViewIfNeeded();
    await day.focus();
    const scrollBefore = await page.evaluate(() => window.scrollY);
    const dayTopBefore = (await day.boundingBox())?.y;
    expect(dayTopBefore).not.toBeUndefined();

    await page.keyboard.press("Enter");
    await expect(day).toHaveAttribute("aria-expanded", "true");
    await expect(day).toBeFocused();
    await expect(page.getByText("No hay movimientos registrados para este día.")).toBeVisible();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await day.boundingBox())?.y).toBeCloseTo(dayTopBefore!, 0);

    const close = page.locator(".planning-calendar-detail").getByRole("button", {name: "Cerrar detalle", exact: true});
    await close.focus();
    await page.keyboard.press("Enter");
    await expect(day).toHaveAttribute("aria-expanded", "false");
    await expect(day).toBeFocused();
    await expect(page.locator(".planning-calendar-detail")).toHaveCount(0);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);
    expect((await day.boundingBox())?.y).toBeCloseTo(dayTopBefore!, 0);
  }
});

addPlanningStep("@webkit-only", "Plan aplica el mes del historial sin remount ni perder el borrador, foco o scroll", async (page) => {
  const augustPlan = structuredClone(planningFixture);
  augustPlan.period.month = "2026-08";
  augustPlan.period.start = "2026-08-01";
  augustPlan.period.end = "2026-08-31";
  augustPlan.metrics.start = "2026-08-01";
  augustPlan.metrics.end = "2026-08-31";
  let releaseAugust!: () => void;
  const allowAugust = new Promise<void>((resolve) => {releaseAugust = resolve;});
  await page.route(/\/api\/planning\/\?month=2026-08(?:&|$)/, async (route) => {
    await allowAugust;
    await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(augustPlan)});
  });
  await page.setViewportSize({width: 390, height: 700});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/?tab=planning");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  await openCreation(page, "Añadir al plan");
  await page.getByRole("button", {name: "Presupuesto", exact: true}).click();
  const limit = page.getByLabel("Límite");
  await limit.fill("240");
  await limit.focus();
  const previousPlan = await marginText(page);
  const scrollBefore = await page.evaluate(() => window.scrollY);

  const augustRequest = page.waitForRequest((request) => request.url().includes("/api/planning/?month=2026-08"));
  await page.evaluate(() => {
    const url = new URL(window.location.href);
    url.searchParams.set("plan_month", "2026-08");
    window.history.pushState({}, "", url);
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  try {
    await augustRequest;
    const month = page.getByLabel("Mes del plan");
    await expect(month).toHaveValue("2026-08");
    await expect(page.locator('.planning-view[aria-busy="true"]')).toBeVisible();
    await expect(limit).toHaveValue("240");
    await expect(limit).toBeFocused();
    expect(await marginText(page)).toEqual(previousPlan);
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    releaseAugust();
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    await expect(month).toHaveValue("2026-08");
    await expect(limit).toHaveValue("240");
    await expect(limit).toBeFocused();

    await page.goBack();
    await expect.poll(() => new URL(page.url()).searchParams.get("plan_month")).toBeNull();
    await expect(month).toHaveValue("2026-09");
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    await expect(limit).toHaveValue("240");
    await expect(limit).toBeFocused();

    await page.goForward();
    await expect.poll(() => new URL(page.url()).searchParams.get("plan_month")).toBe("2026-08");
    await expect(month).toHaveValue("2026-08");
    await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
    await expect(limit).toHaveValue("240");
    await expect(limit).toBeFocused();
    expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

    if (await month.evaluate((input) => input instanceof HTMLInputElement && input.type === "text")) {
      await month.focus();
      await month.selectText();
      await month.pressSequentially("2026-");
      await expect(month).toHaveValue("2026-");
      expect(new URL(page.url()).searchParams.get("plan_month")).toBe("2026-08");
      await month.blur();
      await expect(month).toHaveValue("2026-08");
      await month.focus();
      await month.selectText();
      await month.pressSequentially("2026-09");
      await expect(month).toHaveValue("2026-09");
      await expect.poll(() => new URL(page.url()).searchParams.get("plan_month")).toBeNull();
      await expect(limit).toHaveValue("240");
      await expect(month).toBeFocused();
    }
  } finally {
    releaseAugust();
  }
});

test("Plan vuelve a leer un calendario interrumpido sin preparar el mes dos veces", appStep(scenarioTimeout, async (page) => {
  const requests: string[] = [];
  await page.route("**/api/planning/prepare/", (route) => {
    requests.push("prepare");
    return route.continue();
  });
  await page.route("**/api/planning/?month=2026-12", (route) => {
    requests.push("plan");
    return route.continue();
  });
  await page.route("**/api/planning/calendar/?month=2026-12", (route) => {
    const first = !requests.includes("calendar");
    requests.push("calendar");
    return first ? route.abort("failed") : route.continue();
  });
  await openApp(page, "/?tab=planning&plan_month=2026-12");
  await expect(page.getByRole("alert")).toContainText("No se ha podido cargar el plan de diciembre de 2026.");
  await page.getByRole("button", {name: "Reintentar", exact: true}).press("Enter");
  await expect(page.locator('.planning-calendar-day[data-date="2026-12-01"]')).toBeVisible();
  await expect(page.getByLabel("Mes del plan")).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(requests).toEqual(["prepare", "plan", "calendar", "plan", "calendar"]);
}));

test("Plan identifica el calendario conservado y deja reintentar después de cerrar el aviso", appStep(scenarioTimeout, async (page) => {
  await page.setViewportSize({width: 390, height: 844});
  await page.route("**/api/planning/calendar/?month=2026-12", (route) => route.abort("failed"), {times: 1});
  await openApp(page, "/?tab=planning&plan_month=2026-11");
  const month = page.getByLabel("Mes del plan");
  const title = page.locator(".planning-calendar-month");
  await expect(title).toHaveAccessibleName("Calendario de noviembre de 2026");
  const margin = await marginText(page);
  await page.locator(".planning-calendar-navigation button").last().press("Enter");
  const retry = page.getByRole("button", {name: "Reintentar", exact: true});
  await expect(retry).toHaveAccessibleDescription(/No se ha podido cargar el plan de diciembre/);
  await expect(retry).toBeInViewport({ratio: 1});
  await expect(month).toHaveValue("2026-12");
  await expect(month).toHaveAccessibleDescription(/Datos de noviembre de 2026/);
  await expect(title).toHaveAccessibleName("Calendario de noviembre de 2026");
  expect(await marginText(page)).toEqual(margin);
  await page.getByRole("button", {name: "Descartar aviso"}).press("Enter");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(retry).toBeFocused();
  await expect(retry).toHaveAccessibleDescription("diciembre de 2026");
  await expect(page.locator(".planning-month-notice")).toContainText("Datos de noviembre de 2026");
  await page.keyboard.press("Enter");
  await expect(title).toHaveAccessibleName("Calendario de diciembre de 2026");
  await expect(month).toBeFocused();
  await expect(month).not.toHaveAttribute("aria-describedby");
  await expect(retry).toHaveCount(0);
}));

test("Previsión describe el mes mostrado hasta que se recupera el solicitado", appStep(scenarioTimeout, async page => {
  await page.route("**/api/planning/calendar/?month=2026-12", route => route.abort("failed"), {times: 1});
  await openApp(page, "/?tab=planning&plan_month=2026-11#planning-forecast");
  const section = page.locator("#planning-forecast");
  await expect(section).toHaveAccessibleDescription(/Plan de noviembre de 2026/);
  const dailyRange = await section.locator(".planning-liquidity-panel .section-heading p, .planning-liquidity-summary span").first().innerText();
  await page.locator(".planning-calendar-navigation button").last().press("Enter");
  const retry = page.getByRole("button", {name: "Reintentar", exact: true});
  await expect(retry).toBeVisible();
  await expect(page.getByLabel("Mes del plan")).toHaveValue("2026-12");
  await expect(section).toHaveAccessibleDescription(/Datos de noviembre de 2026/);
  await expect(section.locator(".planning-liquidity-panel .section-heading p, .planning-liquidity-summary span").first()).toHaveText(dailyRange);
  await retry.press("Enter");
  await expect(section).toHaveAccessibleDescription(/Plan de diciembre de 2026/);
  await expect(page.getByLabel("Mes del plan")).toBeFocused();
}));

addPlanningStep("@chromium-only", "Plan conserva datos actuales y cerrados ante fallos de refresh mensual", async (page) => {
  const augustPlan = structuredClone(planningFixture);
  augustPlan.period = {...augustPlan.period, start: "2026-08-01", end: "2026-08-31", month: "2026-08", status: "past", partial: false};
  let augustRequests = 0;
  await page.route(/\/api\/planning\/?\?month=2026-08/, (route) => {
    augustRequests += 1;
    return augustRequests === 1
      ? route.fulfill({status: 503, contentType: "application/json", body: JSON.stringify({error: "Plan de agosto no disponible."})})
      : route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify(augustPlan)});
  });
  await page.route(/\/api\/planning\/?\?month=2026-07/, (route) => route.fulfill({
    status: 503,
    contentType: "application/json",
    body: JSON.stringify({error: "Plan de julio no disponible."}),
  }));
  await page.setViewportSize({width: 390, height: 700});
  await page.emulateMedia({reducedMotion: "reduce"});
  await openApp(page, "/?tab=planning");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const month = page.getByLabel("Mes del plan");

  await openCreation(page, "Añadir al plan");
  await page.getByRole("button", {name: "Presupuesto", exact: true}).click();
  const limit = page.getByLabel("Límite");
  await limit.fill("240");
  const previousPlan = await marginText(page);
  // Keep the month field on screen beneath the sticky header. A native month input
  // otherwise scrolls into view while its segments receive the new value.
  const positionMonth = async () => {
    await month.focus();
    const scroll = await month.evaluate((input) => {
      const header = document.querySelector(".app-header")!.getBoundingClientRect();
      window.scrollTo(0, input.getBoundingClientRect().top + window.scrollY - header.bottom - 12);
      return window.scrollY;
    });
    expect(scroll).toBeGreaterThan(0);
    return scroll;
  };
  const currentScrollBefore = await positionMonth();
  const firstAugustRequest = page.waitForRequest((request) => request.url().includes("/api/planning/?month=2026-08"));
  // The field already has focus. Locator.fill would scroll it back into view.
  await replaceControlledInput(month, "2026-08");
  await firstAugustRequest;

  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Se mantienen los últimos datos cargados.");
  await expect(month).toHaveValue("2026-08");
  await expect(page.locator(".planning-month-notice .planning-period-note")).toContainText("septiembre de 2026");
  await expect(limit).toHaveValue("240");
  expect(await marginText(page)).toEqual(previousPlan);
  await expect(month).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(currentScrollBefore);

  await month.fill("2026-09");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(month).toHaveValue("2026-09");
  await page.setViewportSize({width: 320, height: 700});
  const secondAugustResponse = page.waitForResponse((response) => response.url().includes("/api/planning/?month=2026-08"));
  await month.fill("2026-08");
  await secondAugustResponse;
  expect(augustRequests).toBe(2);
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(month).toHaveValue("2026-08");
  const note = page.locator(".planning-month-notice .planning-period-note");
  await expect(note).toHaveText("Periodo cerrado");
  const noteHeightBefore = await note.evaluate((element) => element.getBoundingClientRect().height);
  const closedScrollBefore = await positionMonth();
  const julyRequest = page.waitForRequest((request) => request.url().includes("/api/planning/?month=2026-07"));
  await replaceControlledInput(month, "2026-07");
  await julyRequest;

  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await expect(page.getByRole("alert")).toContainText("Se mantienen los últimos datos cargados.");
  await expect(month).toHaveValue("2026-07");
  await expect(note).toHaveText("Datos de agosto de 2026 · cerrado");
  expect(await note.evaluate((element) => element.getBoundingClientRect().height)).toBe(noteHeightBefore);
  await expect(month).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(closedScrollBefore);
  await page.getByRole("button", {name: "Descartar aviso"}).click();
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expect(note).toHaveText("Datos de agosto de 2026 · cerrado");
});

addPlanningStep("@webkit-only", "omitir una previsión devuelve el foco y el scroll por teclado y puntero", async (page) => {
  const fixture = structuredClone(planningFixture);
  fixture.occurrences = [{
    id: 9031,
    amount: 125,
    due_date: "2026-09-15",
    rule: {
      name: "Previsión de foco E2E",
      kind: "expense",
      account: {id: 1, name: "Cuenta diaria E2E"},
      category: {id: 4, display_name: "Vivienda E2E"},
    },
  }];
  await page.route(/\/api\/planning\/?\?month=/, (route) => route.fulfill({
    status: 200,
    contentType: "application/json",
    body: JSON.stringify(fixture),
  }));
  await page.setViewportSize({width: 390, height: 700});
  await openApp(page, "/?tab=planning#planning-occurrences");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

  const skip = page.getByRole("button", {name: "Omitir", exact: true});
  const dialog = page.getByRole("dialog", {name: "¿Omitir la previsión «Previsión de foco E2E»?"});
  await expectDialogDismissal(page, skip, dialog);
});

addPlanningStep("@webkit-only", "Plan oculta importes de lectura y protege inputs monetarios en privacidad", async (page) => {
  await page.setViewportSize({width: 390, height: 900});
  await openApp(page, "/?tab=planning");
  await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
  await toggleAmounts(page, true);
  await expect(page.locator(".app-frame")).toHaveClass(/privacy-mode/);
  const visibleMoney = await page.locator(".planning-view .money").evaluateAll((items) => items
    .map((item) => item.textContent?.replace(/\s+/g, " ").trim() || "")
    .filter((value) => /\d[\d.,]*\s*€/.test(value)));
  expect(visibleMoney).toEqual([]);
  const unmarkedMoney = await page.locator(".planning-view").evaluate((view) => {
    const walker = document.createTreeWalker(view, NodeFilter.SHOW_TEXT);
    const leaks: string[] = [];
    let node = walker.nextNode();
    while (node) {
      const value = node.textContent?.replace(/\s+/g, " ").trim() || "";
      const parent = node.parentElement;
      if (/\d[\d.,]*\s*€/.test(value) && parent && !parent.closest(".money")) leaks.push(value);
      node = walker.nextNode();
    }
    return leaks;
  });
  expect(unmarkedMoney).toEqual([]);
  await openCreation(page, "Añadir al plan");
  await page.getByRole("button", {name: "Presupuesto", exact: true}).click();
  await expect(page.getByLabel("Límite")).toHaveCSS("-webkit-text-security", "disc");
});

for (const {viewport, reducedMotion, chromiumOnly = false} of [
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: false},
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: true, chromiumOnly: true},
] as const) {
  addPlanningStep(chromiumOnly ? "@chromium-only" : "@webkit-only", `G12-J1 Plan conserva el borrador y el foco al guardar una regla sugerida en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});

      let createAttempts = 0;
      let subscriptionReviewPosts = 0;
      const firstAttempt = heldRequest();
      await page.route("**/api/category-rules/", async (route) => {
        if (route.request().method() !== "POST") {
          await route.continue();
          return;
        }
        createAttempts += 1;
        if (createAttempts === 1) {
          firstAttempt.markStarted();
          await firstAttempt.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({detail: "No se pudo crear la regla."})});
          return;
        }
        await route.continue();
      });
      await page.route("**/api/subscription-reviews/", async (route) => {
        if (route.request().method() === "POST") subscriptionReviewPosts += 1;
        await route.continue();
      });

      try {
        await openApp(page, "/?tab=planning#planning-candidates-heading");
        const suggestion = page.getByRole("article", {name: "Alquiler mensual E2E"});
        const open = suggestion.getByRole("button", {name: "Revisar Alquiler mensual E2E"});
        await expect(suggestion.locator("input")).toHaveCount(0);
        await open.click();
        const initiatingCandidate = page.getByRole("dialog", {name: "Alquiler mensual E2E"});
        await expect(initiatingCandidate.getByRole("link", {name: "Ver movimientos"})).toBeFocused();
        await initiatingCandidate.getByLabel("Coste anual confirmado (opcional)").fill("161.25");
        await page.keyboard.press("Escape");
        await expect(open).toBeFocused();
        await open.press("Enter");
        await expect(initiatingCandidate.getByLabel("Coste anual confirmado (opcional)")).toHaveValue("161.25");
        const rulesButton = initiatingCandidate.getByRole("button", {name: "Crear regla en Clasificación"});
        await expect(initiatingCandidate.getByLabel("Coste anual confirmado (opcional)")).toBeVisible();
        await expect(initiatingCandidate.getByLabel("Confirmo periodicidad mensual")).toBeVisible();
        await expect(initiatingCandidate.getByRole("button", {name: "Automatizar como recurrente"})).toBeVisible();
        await expect(rulesButton).toBeVisible();
        await rulesButton.scrollIntoViewIfNeeded();
        const rulesBox = await rulesButton.boundingBox();
        const candidateBox = await initiatingCandidate.boundingBox();
        expect(rulesBox).not.toBeNull();
        expect(candidateBox).not.toBeNull();
        expect(rulesBox!.x).toBeGreaterThanOrEqual(candidateBox!.x);
        expect(rulesBox!.x + rulesBox!.width).toBeLessThanOrEqual(candidateBox!.x + candidateBox!.width + 1);
        expect(rulesBox!.y).toBeGreaterThanOrEqual(candidateBox!.y);
        expect(rulesBox!.y + rulesBox!.height).toBeLessThanOrEqual(candidateBox!.y + candidateBox!.height + 1);
        if (viewport.width >= 1024) {
          const mainActionsBox = await initiatingCandidate.locator(".planning-candidate-main-actions").boundingBox();
          expect(mainActionsBox).not.toBeNull();
          expect(rulesBox!.width).toBeGreaterThanOrEqual(208);
          expect(rulesBox!.height).toBeGreaterThanOrEqual(44);
          expect(rulesBox!.x).toBeGreaterThanOrEqual(mainActionsBox!.x + mainActionsBox!.width - 1);
          const sharedRowOverlap = Math.min(rulesBox!.y + rulesBox!.height, mainActionsBox!.y + mainActionsBox!.height)
            - Math.max(rulesBox!.y, mainActionsBox!.y);
          expect(sharedRowOverlap).toBeGreaterThan(0);
        }
        const createCategory = initiatingCandidate.locator('button[data-candidate-action="category"]');
        await expect(createCategory).toBeVisible();
        await createCategory.focus();
        await createCategory.press("Enter");
        await expect(page.getByRole("region", {name: "Clasificación", exact: true})).toBeVisible();
        await expect(page.getByRole("status").filter({hasText: "Sugerencia preparada. Revisa descripción, categoría y condiciones antes de guardar."})).toBeVisible();
        const ruleForm = page.locator("form.entry-form").filter({has: page.getByLabel("Texto a reconocer")});
        const saveRule = ruleForm.locator('button[type="submit"]');
        await expect(saveRule).toBeVisible();
        await saveRule.focus();
        await saveRule.press("Enter");
        await firstAttempt.started;
        await expect(saveRule).toBeFocused();
        await expect(saveRule).toHaveAttribute("aria-disabled", "true");
        await expect(saveRule).toHaveAttribute("aria-busy", "true");

        await saveRule.press("Enter");
        await expect.poll(() => createAttempts).toBe(1);
        firstAttempt.release();
        await expect(page.getByRole("alert").first()).toBeVisible();
        await expect(saveRule).toBeFocused();
        await expect(page.getByLabel("Texto a reconocer")).toHaveValue("Alquiler mensual E2E");

        await saveRule.press("Enter");
        await expect.poll(() => createAttempts).toBe(2);
        await expect(page.getByRole("status").filter({hasText: "Regla de categoría creada."})).toBeVisible();
        await expect(page.getByRole("dialog", {name: "Nueva regla"})).toHaveCount(0);
        const saved = page.getByRole("group", {name: /^Alquiler mensual E2E → /});
        await expect(saved.getByRole("button", {name: "Editar"})).toBeVisible();
        await expect(saved.getByRole("button", {name: "Probar"})).toBeEnabled();
        expect(subscriptionReviewPosts).toBe(0);
      } finally {
        firstAttempt.release();
      }
  });
}

for (const {viewport, reducedMotion, chromiumOnly = false} of [
  {viewport: {label: "móvil", width: 390, height: 700}, reducedMotion: false},
  {viewport: {label: "desktop", width: 1280, height: 480}, reducedMotion: true, chromiumOnly: true},
] as const) {
  addPlanningStep(chromiumOnly ? "@chromium-only" : "@webkit-only", `G12-J3 Plan conserva foco al pausar un recurrente en ${viewport.label} ${reducedMotion ? "reduced-motion" : "motion"}`, async (page) => {
      await page.setViewportSize({width: viewport.width, height: viewport.height});
      await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});

      let currentPlanning = structuredClone(planningFixture);
      const rule = {
        id: 53,
        name: "Internet mensual E2E",
        kind: "expense",
        amount: 42,
        account: currentPlanning.accounts.find((item: {id: number}) => item.id === 1),
        category: currentPlanning.categories.find((item: {id: number}) => item.id === 3),
        frequency: "monthly",
        frequency_display: "Mensual",
        day_of_month: 8,
        start_date: "2026-09-08",
        end_date: "",
        notes: "",
        active: true,
        lifecycle: "active",
        affects_selected_month: true,
      };
      currentPlanning.rules = [rule];
      await page.route(/\/api\/planning\/\?month=/, (route) => route.fulfill({json: currentPlanning}));

      let attempts = 0;
      const firstAttempt = heldRequest();
      await page.route("**/api/recurring-rules/53/", async (route) => {
        if (route.request().method() !== "PATCH") {
          await route.continue();
          return;
        }
        const input = route.request().postDataJSON() as {active: boolean};
        expect(input.active).toBe(false);
        attempts += 1;
        if (attempts === 1) {
          firstAttempt.markStarted();
          await firstAttempt.gate;
          await route.fulfill({status: 400, contentType: "application/json", body: JSON.stringify({error: "No se pudo pausar el recurrente de prueba."})});
          return;
        }
        const updatedRule = {...rule, active: input.active, lifecycle: input.active ? "active" : "paused"};
        currentPlanning.rules = [updatedRule];
        await route.fulfill({status: 200, contentType: "application/json", body: JSON.stringify({ok: true, rule: updatedRule})});
      });

      await openApp(page, "/?tab=planning#planning-recurring-rules");
      await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();
      const ruleRow = page.locator("#planning-recurring-53");
      const toggle = ruleRow.locator("[data-rule-lifecycle-toggle]");
      const trackingHeading = page.getByRole("heading", {name: "Seguimiento", exact: true});
      await toggle.scrollIntoViewIfNeeded();
      await toggle.focus();
      await expect(toggle).toBeInViewport({ratio: 0.98});
      const scrollBefore = await page.evaluate(() => window.scrollY);
      const rowTopBefore = (await ruleRow.boundingBox())?.y ?? 0;
      try {
        await toggle.press("Enter");
        await firstAttempt.started;
        await expectBusyButtonFocused(toggle);
        await expect(ruleRow).toHaveAttribute("aria-busy", "true");
        await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore);
        await toggle.press("Enter");
        await expect.poll(() => attempts).toBe(1);

        firstAttempt.release();
        await expect(page.getByRole("alert").filter({hasText: "No se pudo pausar el recurrente de prueba."})).toBeVisible();
        await expect(ruleRow).toBeVisible();
        await expect(ruleRow.locator(".status-chip")).toHaveText("Activo");
        await expect(toggle).toBeFocused();
        expect(Math.abs(((await ruleRow.boundingBox())?.y ?? 0) - rowTopBefore)).toBeLessThan(1);

        const heightProbe = await startResultHeightProbe(page, '[aria-labelledby="rules-paused"] #planning-recurring-53');
        await toggle.press("Enter");
        await expect.poll(() => attempts).toBe(2);
        await expect(page.getByRole("status")).toContainText("Recurrente pausado.");

        await expect(ruleRow.locator(".status-chip")).toHaveText("Pausado");
        await expect(toggle).not.toHaveAttribute("aria-disabled", "true");
        await expect.poll(() => ruleRow.evaluate((row) =>
          Math.abs(row.getBoundingClientRect().height - row.scrollHeight - 2))).toBeLessThan(3);
        const focusOnToggle = await toggle.evaluate((button) => document.activeElement === button);
        const focusOnTracking = await trackingHeading.evaluate((heading) => document.activeElement === heading);
        expect(focusOnToggle || focusOnTracking).toBe(true);
        const focusTarget = focusOnToggle ? toggle : trackingHeading;
        await expect(focusTarget).toBeFocused();
        await expect(focusTarget).toBeInViewport();
        await expect(page.locator('.planning-view[aria-busy="false"]')).toBeVisible();

        await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        const motion = await heightProbe.evaluate((measure) => measure());
        expect(motion.height).toBeGreaterThan(10);
        expect(motion.sampleCount).toBeGreaterThan(1);
        if (reducedMotion) expect(motion.intermediateRange).toBeLessThan(1);
        else expect(motion.intermediateRange).toBeGreaterThan(10);
      } finally {
        firstAttempt.release();
      }
  });
}

for (const [locale, text] of [["es", es], ["en", en], ["fr", fr], ["de", de]] as const) {
  test("Calendario de suscripciones y desglose de pagos · " + locale, appStep(scenarioTimeout, async page => {
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
      ...planningFixture, calendar_subscriptions: [
        {rule_ids: [702], transaction_ids: ["701"], changed_id: "701", previous_median: 6.99, annual_cost: 83.88, annual_cost_confirmed: true},
      ],
    }}));
    await page.route("**/api/planning/calendar/?month=2026-09", async route => {
      const response = await route.fetch();
      const calendar = await response.json();
      const item = {description: "Música del Sur", account: "Principal", kind: "expense", is_transfer: false};
      const day = (date: string) => calendar.days.find((d: {date: string}) => d.date === date);
      day("2026-09-04").confirmed.push({...item, id: "701", date: "2026-09-04", state: "confirmed", amount: 7.01});
      day("2026-09-16").forecast.push({...item, id: "forecast:702", date: "2026-09-16", state: "forecast", rule_id: 702, amount: 6.99});
      await route.fulfill({response, json: {...calendar, period: planningFixture.period}});
    });
    await openApp(page, "/?tab=planning&plan_month=2026-09#planning-candidates-heading");
    const calendar = page.locator(".planning-calendar");
    await page.getByRole("link", {name: text["planning.cal.viewSubscriptions"]}).click();
    await expect(calendar.getByRole("heading", {name: text["planning.cal.subscriptions"], exact: true})).toBeVisible();
    const charge = calendar.locator('[data-date="2026-09-04"]');
    await expect(charge.locator(".ui-movement-illustration svg")).toBeVisible();
    await expect(charge.locator(".ui-movement-illustration use")).toHaveAttribute("href", /#theater$/);
    await charge.click();
    await expect(calendar.locator(".planning-calendar-change")).toContainText(/6[.,]99/);
    await page.keyboard.press("Escape");
    await expect(charge).toBeFocused();
    await charge.press("Enter");
    const payment = calendar.locator(".planning-calendar-detail .planning-calendar-item-description").filter({hasText: "Música del Sur"});
    await payment.press("Enter");
    const cost = calendar.getByRole("dialog").locator(".planning-calendar-totals > div").last();
    await expect(cost.locator("dt")).toHaveText(text["planning.sub.confirmedAnnual"]);
    await expect(cost.locator("dd")).toContainText(/83[.,]88/);
    await page.keyboard.press("Escape");
    if (await page.evaluate(() => matchMedia("(min-width: 64rem)").matches)) {
      await expect(payment).toBeFocused();
      await expect(charge).toHaveAttribute("aria-expanded", "true");
      await page.keyboard.press("Escape");
    }
    await expect(charge).toBeFocused();
    const pending = calendar.getByRole("button", {name: new RegExp(text["planning.cal.pending"])});
    for (const width of [320, 390, 1280]) {
      await page.setViewportSize({width, height: 844});
      await expect(calendar.locator(".planning-calendar-summary")).toContainText(/6[.,]99/);
      expect(await calendar.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await pending.click();
      const dialog = calendar.getByRole("dialog");
      await expect(dialog.locator(".planning-calendar-totals")).toContainText(/7[.,]01.*6[.,]99.*83[.,]88/);
      await expect(dialog.locator(".planning-calendar-totals dt").last()).toHaveText(text["planning.sub.confirmedAnnual"]);
      await expect(dialog.getByRole("listitem")).toContainText("Música del Sur");
      await expect(dialog.locator(".ui-movement-illustration use")).toHaveAttribute("href", /#theater$/);
      await expect(dialog.locator("time")).toHaveAttribute("datetime", "2026-09-16");
      if (width === 1280) await expect(dialog.getByRole("button", {name: "Música del Sur"})).toBeFocused();
      await page.keyboard.press("Escape");
      await expect(pending).toBeFocused();
    }
    await page.setViewportSize({width: 320, height: 640});
    await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
    await pending.press("Enter");
    const dialog = calendar.getByRole("dialog");
    const close = dialog.locator(".ui-sheet__close");
    await expect(close).toBeFocused();
    await expect(close).toBeInViewport({ratio: 1});
    await expect(dialog.getByRole("heading")).toBeInViewport({ratio: 1});
    await expect(dialog.locator("dd").first()).toBeInViewport({ratio: 1});
    await page.keyboard.press("Tab");
    const first = dialog.getByRole("button", {name: "Música del Sur"});
    await expect(first).toBeFocused();
    await expect(first).toBeInViewport({ratio: 1});
    await page.keyboard.press("Shift+Tab");
    await expect(close).toBeFocused();
    await expect(close).toBeInViewport({ratio: 1});
    await page.keyboard.press("Escape");
    await expect(pending).toBeFocused();
  }));
}

test("Plan conserva los céntimos y la moneda junto al coste anual largo", appStep(scenarioTimeout, async page => {
  await preparePlanningPage(page);
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, calendar_subscriptions: [
      {rule_ids: [], transaction_ids: [], changed_id: null, previous_median: 6.99, annual_cost: 1_234_567_890_123.45, annual_cost_confirmed: true},
    ],
  }}));
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-subscriptions");
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await page.locator("#planning-subscriptions .planning-calendar-summary button").press("Enter");
  const total = page.getByRole("dialog").locator(".planning-calendar-totals dd").last();
  await expect(total).toHaveText("1.234.567.890.123,45 €");
  await expect.poll(() => total.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const bounds = element.closest("dl")!.getBoundingClientRect();
    const text = range.getBoundingClientRect();
    return range.getClientRects().length === 1 && text.left >= bounds.left - 1 && text.right <= bounds.right + 1;
  })).toBe(true);
}));

test("El resumen sin suscripciones cabe con texto al doble y permite volver a las sugerencias", appStep(scenarioTimeout, async page => {
  await preparePlanningPage(page);
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {...planningFixture, calendar_subscriptions: []}}));
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-subscriptions");
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  const calendar = page.locator("#planning-subscriptions");
  const suggestions = calendar.getByRole("link", {name: "Suscripciones por revisar", exact: true});
  await expect(suggestions).toBeVisible();
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
  const summary = calendar.locator(".planning-calendar-summary button");
  await summary.press("Enter");
  const dialog = calendar.getByRole("dialog");
  await expect(dialog.locator(".planning-calendar-totals dd")).toHaveCount(3);
  await expect.poll(() => dialog.evaluate(element =>
    [...element.querySelectorAll(".ui-sheet__close, .planning-calendar-totals dd")].every(control => {
      const {left, right} = control.getBoundingClientRect();
      return left >= 0 && right <= document.documentElement.clientWidth;
    }))).toBe(true);
  await dialog.locator(".ui-sheet__close").click();
  await expect(summary).toBeFocused();
  await suggestions.press("Enter");
  await expect(page.locator("#planning-candidates-heading")).toBeFocused();
}));

test("Plan abre el día pulsado hasta el borde de la última cifra con el texto al doble", appStep(scenarioTimeout, async page => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-12");
  const days = page.locator(".planning-calendar-day");
  const tenth = page.locator('.planning-calendar-day[data-date="2026-12-10"]');
  await expect(tenth).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  for (const width of [320, 390, 1366]) {
    await page.setViewportSize({width, height: 640});
    expect(await page.locator(".planning-calendar-navigation").evaluate(nav => {
      const input = nav.querySelector("input")!.getBoundingClientRect();
      return input.height >= 44 && input.bottom <= nav.getBoundingClientRect().bottom;
    })).toBe(true);
    await tenth.evaluate(day => day.scrollIntoView({block: "center", behavior: "instant"}));
    const point = await tenth.locator(".planning-calendar-day-number").evaluate(number => {
      const range = document.createRange();
      range.selectNodeContents(number);
      const rect = range.getBoundingClientRect();
      return {x: rect.right - 2, y: rect.y + rect.height / 2};
    });
    await page.mouse.click(point.x, point.y);
    await expect(tenth).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Escape");
    await expect(tenth).toHaveAttribute("aria-expanded", "false");
    expect(await days.evaluateAll(buttons => buttons.every(button => {
      const cell = button.getBoundingClientRect();
      const marker = button.querySelector(".planning-calendar-mark")!.getBoundingClientRect();
      return marker.left >= cell.left && marker.right <= cell.right;
    }))).toBe(true);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
}));

test("Plan conserva el importe completo en el día y en la ficha con el texto al doble", appStep(scenarioTimeout, async page => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page, "/?tab=planning&plan_month=2026-07");
  const day = page.locator('.planning-calendar-day[data-date="2026-07-02"]');
  await expect(day).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await day.click();
  const item = page.locator(".planning-calendar-item");
  const name = item.getByRole("button", {name: "Nómina mensual E2E"});
  const dialog = page.getByRole("dialog");
  for (const container of [item, dialog]) {
    if (container === dialog) await name.press("Enter");
    const value = container.locator(".money").first();
    await expect(value).toHaveText(/2\.?310,00\s*€/);
    expect(await value.evaluate(el => {
      const range = document.createRange();
      range.selectNodeContents(el);
      return range.getClientRects().length;
    })).toBe(1);
    expect(await container.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  }
  await page.keyboard.press("Escape");
  await expect(dialog).toBeHidden();
  await expect(day).toBeFocused();
}));

test("Plan abre la ficha con el foco y el importe visibles en una ventana baja", appStep(scenarioTimeout, async page => {
  await page.setViewportSize({width: 568, height: 320});
  await openApp(page, "/?tab=planning&plan_month=2026-07");
  const day = page.locator('.planning-calendar-day[data-date="2026-07-02"]');
  await expect(day).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  await day.press("Enter");
  await page.locator(".planning-calendar-item button").press("Enter");
  const dialog = page.getByRole("dialog");
  const close = dialog.locator(".ui-sheet__close");
  const action = dialog.getByRole("link", {name: "Ver movimientos"});
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ratio: 1});
  await expect(dialog.locator(".money").first()).toBeInViewport({ratio: 1});
  await page.keyboard.press("Tab");
  await expect(action).toBeFocused();
  await expect(action).toBeInViewport({ratio: 1});
  await page.keyboard.press("Shift+Tab");
  await expect(close).toBeFocused();
  await expect(close).toBeInViewport({ratio: 1});
  await page.keyboard.press("Escape");
  await expect(day).toBeFocused();
}));

test("Al cerrar el último pago, el día y la fecha siguiente quedan entre las barras", appStep(scenarioTimeout, async page => {
  const date = "2026-09-04";
  const charges = Array.from({length: 12}, (_, i) => ({
    id: String(701 + i), date, state: "confirmed", amount: 7.01, description: "Pago " + (i + 1),
    account: "Principal", kind: "expense", is_transfer: false,
  }));
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, calendar_subscriptions: charges.map(({id}) => ({
      rule_ids: [], transaction_ids: [id], changed_id: null, previous_median: 6.99, annual_cost: 83.88,
    })),
  }}));
  await page.route("**/api/planning/calendar/?month=2026-09", async route => {
    const response = await route.fetch();
    const calendar = await response.json();
    calendar.days.find((day: {date: string}) => day.date === date).confirmed.push(...charges);
    await route.fulfill({response, json: {...calendar, period: planningFixture.period}});
  });
  await page.setViewportSize({width: 568, height: 320});
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-subscriptions");
  const day = page.locator('[data-date="' + date + '"]');
  await expect(day).toContainText("+11");
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  await day.press("Enter");
  const last = page.locator(".planning-calendar-detail").getByRole("button", {name: "Pago 12"});
  await last.focus();
  await last.evaluate(element => element.scrollIntoView({block: "center", behavior: "instant"}));
  await page.keyboard.press("Enter");
  await expect(page.getByRole("dialog", {name: "Pago 12"})).toBeVisible();
  await page.keyboard.press("Escape");
  for (const cell of [day, page.locator('[data-date="2026-09-05"]')]) {
    if (cell !== day) await page.keyboard.press("ArrowRight");
    await expect(cell).toBeFocused();
    await expect.poll(() => cell.evaluate(element => {
      const rect = element.getBoundingClientRect();
      const header = document.querySelector(".app-header")!.getBoundingClientRect();
      const nav = document.querySelector(".bottom-nav")!.getBoundingClientRect();
      return rect.top >= header.bottom - 1 && rect.bottom <= nav.top + 1 &&
        element.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
  }
}));

test("Plan mantiene visible el día enfocado al recorrer semanas con otro día abierto", appStep(scenarioTimeout, async page => {
  for (const width of [390, 1366]) {
    await page.setViewportSize({width, height: 768});
    await openApp(page, "/?tab=planning&plan_month=2026-12");
    const day = (n: number) => page.locator(`.planning-calendar-day[data-date="2026-12-${n}"]`);
    await day(10).focus();
    await page.keyboard.press("Enter");
    for (const n of [17, 24]) {
      await page.keyboard.press("ArrowDown");
      await expect(day(10)).toHaveAttribute("aria-expanded", "true");
      await expect(day(n)).toBeFocused();
      await expect.poll(() => day(n).evaluate(button => {
        const {x, y, width, height} = button.getBoundingClientRect();
        return button.contains(document.elementFromPoint(x + width / 2, y + height / 2));
      })).toBe(true);
    }
    await page.keyboard.press("Escape");
    await expect(day(10)).toHaveAttribute("aria-expanded", "false");
    await expect(day(24)).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(day(24)).toHaveAttribute("aria-expanded", "true");
    await page.keyboard.press("Tab");
    await expect(page.locator(".planning-calendar-detail header button")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(day(24)).toBeFocused();
  }
}));

test("Calendario de Plan abre la fecha elegida sin sustituir el borrador y mantiene el filtro al navegar", appStep(scenarioTimeout, async page => {
  await page.setViewportSize({width: 360, height: 800});
  await openApp(page, "/?tab=planning&plan_month=2027-01#planning-recurring");
  const calendar = page.locator(".planning-calendar");
  await calendar.getByRole("button", {name: "Mes anterior"}).click();
  await expect(calendar.locator(".planning-calendar-navigation")).toContainText("diciembre de 2026");
  await expect(calendar.getByRole("heading", {name: "Recurrentes", exact: true})).toBeInViewport({ratio: 1});
  const empty = calendar.getByRole("group", {name: /Calendario de diciembre/}).locator(".planning-calendar-day:not(.outside-month):not(.has-amounts)");
  const date = await empty.first().getAttribute("data-date");
  await empty.first().click();
  const create = calendar.getByRole("button", {name: "Nuevo recurrente"});
  await create.click();
  const form = page.locator(".planning-composers");
  await expect(form.locator('[name="start_date"]')).toHaveValue(date!);
  await expect(form.locator('[name="day_of_month"]')).toHaveValue(String(Number(date!.slice(-2))));
  await form.locator('[name="name"]').fill("Borrador");
  await form.getByRole("button", {name: "Cerrar recurrente"}).click();
  await empty.last().click();
  await create.click();
  await expect(form.locator('[name="name"]')).toHaveValue("Borrador");
  await expect(form.locator('[name="start_date"]')).toHaveValue(date!);
  await expect(form).toContainText(es["planning.cal.draftKept"]);
}));

test("Suscripciones muestra el mes y permite ver tres cargos sin desplazar las semanas", appStep(scenarioTimeout, async page => {
  await page.setViewportSize({width: 402, height: 874});
  const entries = [
    [2, "Piscina", 2800], [5, "Clases de música", 1800], [9, "Nube", 349],
    [12, "Club de cine", 999], [12, "Club de lectura", 750], [12, "Herramientas", 1400],
    [18, "Yoga", 1600], [22, "Piano", 899], [27, "Fotos", 450],
  ] as const;
  await page.route("**/api/planning/?month=2027-01", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), calendar_subscriptions: entries.map(([, , cents], index) => ({
      rule_ids: [700 + index], transaction_ids: [], annual_cost: cents * 12 / 100, changed_id: null, previous_median: cents / 100,
    }))}});
  });
  await page.route("**/api/planning/calendar/?month=2027-01", async route => {
    const response = await route.fetch();
    const calendar = await response.json();
    calendar.period.as_of = "2026-12-29";
    for (const day of calendar.days) {
      day.confirmed = [];
      day.forecast = entries.flatMap(([n, description, cents], i) => Number(day.date.slice(-2)) === n ? [{
        id: "forecast:" + (700 + i) + ":" + day.date, date: day.date, rule_id: 700 + i, state: "forecast", amount: cents / 100,
        kind: "expense", is_transfer: false, description, account: "Principal",
      }] : []);
    }
    await route.fulfill({response, json: calendar});
  });
  await openApp(page, "/?tab=planning&plan_month=2027-01#planning-subscriptions");
  const calendar = page.locator(".planning-calendar");
  await expect(calendar.getByRole("heading", {name: "Suscripciones", exact: true})).toBeVisible();
  await expect(calendar.locator(".planning-calendar-summary")).toContainText(/110,47/);
  const rows = calendar.locator(".planning-calendar-agenda li");
  await expect(rows.first()).toContainText(/Piscina.*28,00/);
  await expect(calendar.locator(".outside-month .planning-calendar-services")).toHaveCount(0);
  const day = calendar.locator('[data-date="2027-01-12"]');
  await expect(day).toContainText("+2");
  const bar = page.locator(".bottom-nav");
  await page.evaluate(() => document.fonts.ready);
  const bottom = (await bar.boundingBox())!.y;
  const edge = (locator: typeof day) => locator.evaluate(el => el.getBoundingClientRect().bottom);
  await expect(rows).toHaveCount(3);
  expect(await edge(rows.nth(2))).toBeLessThanOrEqual(bottom);
  const before = await edge(day);
  await day.click();
  const detail = calendar.locator(".planning-calendar-detail");
  await expect(detail).toContainText(/31,49.*Club de cine.*Club de lectura.*Herramientas/);
  await expect(detail).toBeInViewport({ratio: 1});
  expect(await edge(detail)).toBeLessThanOrEqual(bottom);
  expect(await edge(day)).toBeCloseTo(before, 0);
  await page.keyboard.press("Escape");
  await expect(day).toBeFocused();
  await expect(detail).toHaveCount(0);
  await calendar.locator(".planning-calendar-summary button").click();
  await expect(calendar.getByRole("dialog")).toContainText(/110,47/);
  await expect(calendar.getByRole("dialog").getByRole("listitem")).toHaveCount(9);
  await page.keyboard.press("Escape");
  await calendar.getByRole("link", {name: "Calendario financiero"}).click();
  await expect(calendar.getByRole("heading", {name: "Calendario financiero"})).toBeVisible();
}));

test("El margen del calendario cambia al omitir un pago y la regla sigue en el mes siguiente", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  await openApp(page);
  const csrf = (await page.context().cookies()).find(({name}) => name === "csrftoken")?.value;
  expect(csrf).toBeTruthy();
  const bootstrap = await page.request.get("/api/bootstrap/").then(response => response.json());
  const account = bootstrap.accounts.find(({active}: {active: boolean}) => active);
  const category = bootstrap.categories.find(({display_name}: {display_name: string}) => display_name === "Comida E2E");
  const response = await page.request.post("/api/recurring-rules/", {
    headers: {"X-CSRFToken": csrf!},
    data: {name: "Club de cine", kind: "expense", account: String(account.id), amount: "9.99", category: String(category.id),
      frequency: "monthly", day_of_month: 12, start_date: "2099-01-12", active: true},
  });
  expect(response.status()).toBe(201);

  await openApp(page, "/?tab=planning&plan_month=2099-01");
  const calendar = page.locator(".planning-calendar");
  const margin = calendar.locator(".planning-calendar-margin");
  const totals = calendar.locator(".planning-calendar-summary");
  await expect(totals).toContainText("9,99");
  const getMargin = async () => (await (await page.request.get("/api/planning/?month=2099-01")).json()).margin.available;
  const before = await getMargin();
  await margin.click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.locator('[data-item="pending_recurring"] dd')).toContainText("9,99");
  await sheet.getByRole("button", {name: "Revisar pagos"}).click();
  await sheet.getByRole("button", {name: "Club de cine"}).click();
  await sheet.getByRole("button", {name: "Omitir solo este pago"}).click();
  await sheet.getByRole("button", {name: "Cancelar"}).click();
  await expect(totals).toContainText("9,99");

  const day = calendar.locator('[data-date="2099-01-12"]');
  await day.click();
  await calendar.getByRole("article").getByRole("button", {name: "Club de cine"}).click();
  await sheet.getByRole("button", {name: "Omitir solo este pago"}).click();
  await sheet.getByRole("button", {name: "Omitir previsión"}).click();
  await expect(totals).toContainText("0,00");
  await expect(day).toBeFocused();
  expect(Math.round(100 * (await getMargin() - before))).toBe(999);
  await calendar.getByRole("button", {name: "Mes siguiente"}).click();
  await expect(totals).toContainText("9,99");
  await calendar.locator(".planning-calendar-agenda").getByRole("button", {name: /Club de cine/}).click();
  await sheet.getByRole("button", {name: "Editar recurrente"}).click();
  const form = page.locator(".planning-composers form");
  await expect(form.locator('[name="name"]')).toHaveValue("Club de cine");
  await form.locator('[name="name"]').press("Escape");
  await calendar.locator('[data-date="2099-02-13"]').click();
  await calendar.getByRole("button", {name: "Añadir movimiento"}).click();
  await expect(page.locator('.transaction-composer-open input[type="date"]')).toHaveValue("2099-02-13");
});

test("Plan en PC mantiene el calendario y las secciones junto al seguimiento", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const nav = page.locator(".planning-sections");
  for (const [width, id] of [[1440, "planning-budgets"], [1056, "planning-recurring-rules"]] as const) {
    await page.setViewportSize({width, height: 800});
    const link = nav.locator(`[href="#${id}"]`);
    await link.press("Enter");
    await expect(link).toHaveAttribute("aria-current", "page");
    await expect(link).toBeInViewport({ratio: 1});
    await expect(page.locator("#" + id)).toBeFocused();
    const calendar = await page.locator(".planning-calendar-month").boundingBox();
    const panel = await page.locator("#" + id).boundingBox();
    expect(calendar!.x + calendar!.width).toBeLessThan(panel!.x);
    expect(calendar!.y).toBeLessThan(panel!.y + panel!.height);
    if (id === "planning-budgets") {
      await page.setViewportSize({width: 1056, height: 768});
      await expect(page.locator("#planning-new-budget")).toBeInViewport({ratio: 1});
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(1056);
      await page.setViewportSize({width, height: 800});
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width);
  }
  const month = nav.locator('[href="#planning-all"]');
  await month.press("Enter");
  await expect(month).toHaveAttribute("aria-current", "page");
  await expect(page.locator("#planning-all")).toBeFocused();
  await page.setViewportSize({width: 1280, height: 800});
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => nav.locator("a").evaluateAll(links => new Set(links.map(link => link.offsetTop)).size)).toBe(1);
});

test("Plan en PC separa el cierre de la liquidez y de las listas vigentes", async ({page}) => {
  await page.setViewportSize({width: 1056, height: 768});
  await openApp(page, "/?tab=planning&plan_month=2026-12#planning-forecast");
  const month = page.locator(".planning-projection-panel .planning-month-control input");
  const range = page.locator(".planning-liquidity-panel .section-heading p");
  await expect(month).toHaveValue("2026-12");
  await expect(range).toHaveText(/\d{2}\/\d{2}\/\d{4} – \d{2}\/\d{2}\/\d{4}/);
  const dates = await range.innerText();
  await page.getByRole("button", {name: "Mes anterior"}).press("Enter");
  await expect(month).toHaveValue("2026-11");
  await expect(page.locator("#planning-section-period")).toContainText("noviembre de 2026");
  await expect(range).toHaveText(dates);
  await expect(page.locator(".planning-liquidity-panel .section-header button")).toHaveText(es["planning.liq.editAria"]);
  for (const section of ["savings", "candidates-heading"]) {
    await page.locator(`.planning-sections a[href="#planning-${section}"]`).press("Enter");
    await expect(page.locator("#planning-section-period")).toHaveText(/^Datos a /);
    await expect(page.locator(".planning-month-control")).toHaveCount(0);
  }
  await page.locator('.planning-sections a[href="#planning-all"]').press("Enter");
  await expect(page.getByLabel("Mes del plan")).toHaveValue("2026-11");
});

test("Plan en PC recupera el pago y su día al volver de Movimientos", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await openApp(page, "/?tab=planning&plan_month=2026-07");
  const day = page.locator('[data-date="2026-07-02"]');
  await day.press("Enter");
  await page.locator(".planning-calendar-detail .planning-calendar-item-description").first().press("Enter");
  const dialog = page.getByRole("dialog", {name: "Nómina mensual E2E"});
  const link = dialog.getByRole("link", {name: "Ver movimientos"});
  await link.press("Enter");
  await expect(page.locator(".transactions-page")).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await page.goBack();
  await expect(link).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(day).toHaveAttribute("aria-expanded", "true");
  await expect(page.locator(".planning-calendar-detail")).toContainText("Nómina mensual E2E");
});

test("Plan en PC prioriza el gasto ya excedido y evita duplicar la creación de recurrentes", async ({page}) => {
  await preparePlanningPage(page);
  await page.setViewportSize({width: 1280, height: 780});
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture,
    margin: {...planningFixture.margin, expected_income: 100, confirmed_expense: 120, available: -320},
    budget_progress: [{id: 1, category: planningFixture.categories[0], limit: 100, spent: 120, remaining: -20,
      actual_percent: 120, projected_percent: 120, percent: 120, pace: "high"}],
  }}));
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  await page.locator(".planning-calendar-margin").click();
  await expect(page.locator(".planning-margin-alert")).toHaveAttribute("href", "#planning-budgets");
  await expect(page.locator('.planning-margin-sheet a[href="#planning-budgets"]')).toHaveCount(1);
  await page.keyboard.press("Escape");
  await page.locator('.planning-sections a[href="#planning-recurring-rules"]').press("Enter");
  await expect(page.locator("#planning-new-recurring")).toBeVisible();
  await expect(page.locator("#planning-recurring-rules .planning-empty")).toHaveText(es["planning.rules.emptyHint"]);
  await expect(page.getByRole("button", {name: es["planning.rules.addEmpty"]})).toHaveCount(0);
});

test("Plan en PC enfoca la siguiente sugerencia al terminar la revisión", async ({page}) => {
  await preparePlanningPage(page);
  await page.setViewportSize({width: 1280, height: 480});
  const planning = structuredClone(planningFixture);
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: planning}));
  await page.route("**/api/subscription-reviews/", route => {
    planning.subscription_candidates[0].review_status = "dismissed";
    return route.fulfill({json: {ok: true}});
  });
  await openApp(page, "/?tab=planning&plan_month=2026-09#planning-candidates-heading");
  await page.getByRole("button", {name: "Revisar Alquiler mensual E2E"}).press("Enter");
  await page.getByRole("button", {name: "Descartar sugerencia"}).press("Enter");
  const next = page.getByRole("button", {name: "Revisar Compra supermercado E2E"});
  await expect(next).toBeFocused();
  await expect(next).toBeInViewport({ratio: 1});
});

test("Al volver al pago recurrente de la agenda de PC se recuperan el enlace y su botón de origen", async ({page}) => {
  await page.setViewportSize({width: 1440, height: 900});
  await preparePlanningPage(page);
  await page.route(/\/api\/planning\/\?month=/, route => route.fulfill({json: {
    ...planningFixture, rules: [monthlyRule(1)],
    calendar_subscriptions: [{transaction_ids: [], rule_ids: [1], annual_cost: 300, changed_id: null, previous_median: 25}],
  }}));
  await page.route("**/api/planning/calendar/?month=2026-09", async route => {
    const response = await route.fetch();
    const calendar = await response.json();
    const date = "2026-09-10";
    calendar.days.find((day: {date: string}) => day.date === date).forecast.push({
      id: "forecast:1", date, state: "forecast", amount: 25, rule_id: 1, description: "Club de cine",
      account: "Principal", kind: "expense", is_transfer: false,
    });
    await route.fulfill({response, json: {...calendar, period: planningFixture.period}});
  });
  await openApp(page, "/?tab=planning&plan_month=2026-09");
  const opener = page.locator(".planning-calendar-agenda").getByRole("button", {name: /Club de cine/});
  await opener.click();
  const dialog = page.getByRole("dialog", {name: "Club de cine"});
  await expect(dialog.getByRole("button", {name: "Editar recurrente"})).toBeVisible();
  const link = dialog.getByRole("link", {name: "Ver movimientos"});
  await link.click();
  await expect(page.locator(".transactions-page")).toBeVisible();
  await page.goBack();
  await expect.soft(link).toBeFocused();
  await page.keyboard.press("Escape");
  await expect(opener).toBeFocused();
});
