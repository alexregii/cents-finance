import assert from "node:assert/strict";
import {chromium, expect} from "playwright/test";
import {reviewWithRows, screens, waitForActiveScreen, waitForMountedScreens} from "./screen-readiness.mjs";

const baseUrl = process.argv[2] || "http://127.0.0.1:15177";
const browser = await chromium.launch({headless: true});
const context = await browser.newContext({viewport: {width: 1365, height: 900}, locale: "es-ES", serviceWorkers: "block"});
const page = await context.newPage();
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));

try {
  await page.goto(`${baseUrl}/`, {waitUntil: "domcontentloaded"});
  await page.getByRole("heading", {name: "Resumen", exact: true}).waitFor();
  await waitForMountedScreens(page);
  for (const tab of Object.keys(screens)) {
    const inactive = page.locator(`[data-cached-tab="${tab}"]`);
    assert.equal(await inactive.getAttribute("aria-hidden"), "true", `La pestaña precargada ${tab} no se expone mientras está inactiva.`);
    assert.equal(await inactive.evaluate((element) => element.inert), true, `La pestaña precargada ${tab} no admite foco ni interacción mientras está inactiva.`);
  }

  const navigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"});
  // A three-month report can have a summary but no expenses to plot.
  const waitForTab = tab => waitForActiveScreen(page, tab, tab === "statistics"
    ? '.stats-view[aria-busy="false"] .stats-summary-panel' : screens[tab].ready);
  const go = async (tab) => {
    await navigation.getByRole("button", {name: screens[tab].label, exact: true}).click();
    await waitForTab(tab);
  };

  await go("transactions");
  const query = page.getByRole("searchbox", {name: "Búsqueda", exact: true});
  const count = page.locator(screens.transactions.ready);
  const initialResultLabel = await count.innerText();
  const noMatch = "__state_roundtrip_no_match__";
  await query.fill(noMatch);
  await page.waitForURL(url => url.searchParams.get("q") === noMatch);
  await page.getByRole("heading", {name: "No hay movimientos para mostrar.", exact: true}).waitFor();

  await go("review");
  const batchDialog = page.getByRole("dialog", {name: "Lotes CSV", exact: true});
  const batchButtons = batchDialog.locator(".batch-select-button");
  const openBatches = async () => {
    await page.getByRole("button", {name: "Más opciones de revisión"}).click();
    await page.getByRole("button", {name: "Lotes CSV", exact: true}).click();
    await batchDialog.waitFor();
  };
  await openBatches();
  const total = await batchButtons.count();
  if (total) await page.locator(reviewWithRows).waitFor();
  else await batchDialog.getByText("No hay lotes CSV en revisión.", {exact: true}).waitFor();
  const closeBatches = () => batchDialog.getByRole("button", {name: "Cerrar", exact: true}).click();
  let chosen;
  let filename;
  if (total > 1) {
    const pressed = await batchButtons.evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-pressed")));
    assert.equal(pressed.filter(value => value === "true").length, 1);
    const index = pressed.indexOf("false");
    assert.ok(index >= 0);
    chosen = batchButtons.nth(index);
    filename = await chosen.locator("strong").innerText();
    await chosen.click();
    await batchDialog.waitFor({state: "hidden"});
    await page.locator(reviewWithRows).waitFor();
  } else {
    await closeBatches();
  }

  await go("transactions");
  assert.equal(await query.inputValue(), noMatch, "La búsqueda de Movimientos se conserva al cambiar de pestaña.");
  await query.fill("");
  await page.waitForURL(url => !url.searchParams.has("q"));
  await expect(count).toHaveText(initialResultLabel);

  if (chosen) {
    await go("review");
    await openBatches();
    await expect(chosen.locator("strong")).toHaveText(filename);
    await expect(chosen).toHaveAttribute("aria-pressed", "true");
    await expect(batchDialog.locator('.batch-select-button[aria-pressed="true"]')).toHaveCount(1);
    await closeBatches();
  }

  await go("statistics");
  const changeReport = page.getByRole("button", {name: "Cambiar informe", exact: true});
  const report = page.getByRole("dialog", {name: "Cambiar periodo y base"});
  const threeMonths = report.getByRole("button", {name: "3 meses", exact: true});
  const closeReport = () => report.getByRole("button", {name: "Cerrar", exact: true}).click();
  const checkPeriod = async () => {
    assert.equal(new URL(page.url()).searchParams.get("period"), "3");
    await changeReport.click();
    await expect(threeMonths).toHaveAttribute("aria-pressed", "true");
    await closeReport();
  };
  await changeReport.click();
  const [periodResponse] = await Promise.all([
    page.waitForResponse(response => {
      const url = new URL(response.url());
      return url.pathname === "/api/statistics/" && url.searchParams.get("period") === "3";
    }),
    threeMonths.click(),
  ]);
  assert.equal(periodResponse.status(), 200);
  await closeReport();
  await expect(page.locator(".stats-period-shortcut")).toHaveText("3 meses");
  await waitForTab("statistics");
  await go("transactions");
  await go("statistics");
  await checkPeriod();
  await page.goBack();
  await waitForTab("transactions");
  await page.goForward();
  await waitForTab("statistics");
  await checkPeriod();

  if (errors.length) throw new Error(errors.join(" | "));
  console.log(JSON.stringify({
    ok: true,
    preserved: ["search filter across tabs", ...(chosen ? ["CSV batch selection across tabs"] : []),
      "statistics period and URL across tabs and browser history"],
    skipped: chosen ? [] : ["CSV batch selection requires at least two batches"],
    pageErrors: 0,
  }));
} finally {
  await context.close();
  await browser.close();
}
