// Run only against the disposable Compose demo. No real records or credentials.
import assert from "node:assert/strict";
import {chromium, webkit} from "playwright";

const port = process.env.CENTS_DEMO_PORT || "8081";
assert.match(port, /^\d{1,5}$/);
const base = `http://127.0.0.1:${port}/`;
const routes = ["dashboard", "transactions", "review", "statistics", "planning", "accounts", "settings"];
const screens = {
  "en-GB": {
    titles: ["Overview", "Transactions", "Review", "Statistics", "Plan", "Accounts", "Settings"],
    enter: "Enter demo", manual: "Manual transaction", bank: "Bank queue",
    shortcuts: ["Add expense", "Review bank activity", "Statistics"],
  },
  "es-ES": {
    titles: ["Resumen", "Movimientos", "Revisión", "Estadísticas", "Plan", "Cuentas", "Ajustes"],
    enter: "Entrar en la demo", manual: "Movimiento manual", bank: "Cola bancaria",
    shortcuts: ["Añadir gasto", "Revisar movimientos bancarios", "Estadísticas"],
  },
  "fr-FR": {
    titles: ["Synthèse", "Opérations", "À vérifier", "Statistiques", "Plan", "Comptes", "Paramètres"],
    enter: "Accéder à la démo", manual: "Opération manuelle", bank: "Opérations bancaires en attente",
    shortcuts: ["Ajouter une dépense", "Vérifier les opérations bancaires", "Statistiques"],
  },
  "de-DE": {
    titles: ["Übersicht", "Buchungen", "Prüfen", "Statistik", "Plan", "Konten", "Einstellungen"],
    enter: "Demo starten", manual: "Manuelle Buchung", bank: "Offene Bankumsätze",
    shortcuts: ["Ausgabe hinzufügen", "Bankbuchungen prüfen", "Statistik"],
  },
};
// The navigation title appears before the requested screen's data. Measure the
// loaded view and let its requests finish before navigating to the next URL.
const ready = {
  dashboard: ".dashboard-shell",
  transactions: '.transactions-page[data-screen-ready="true"][aria-busy="false"]',
  review: '.review-page[data-review-bank-ready="true"]',
  statistics: '.stats-view[aria-busy="false"]',
  planning: '.planning-view[aria-busy="false"]',
  accounts: ".accounts-view",
  settings: ".settings-index",
};
const widths = [360, 375, 390, 430];

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    for (const [locale, screen] of Object.entries(screens)) {
      const page = await browser.newPage({
        locale, viewport: {width: 390, height: 844}, isMobile: true, hasTouch: true, reducedMotion: "reduce",
      });
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on("pageerror", error => errors.push(error.message));
      page.on("response", response => {
        if (response.status() >= 400) errors.push([response.status(), new URL(response.url()).pathname]);
      });
      const session = await page.request.get(base + "api/auth/session/");
      assert.equal((await session.json()).demo_mode, true, "Start the disposable Cents demo first");
      await page.goto(base);
      await page.getByRole("button", {name: screen.enter}).click();
      await page.locator(".app-shell").waitFor();
      assert.equal(await page.locator("html").getAttribute("lang"), locale.split("-")[0]);
      const manifestUrl = await page.locator('link[rel="manifest"]').evaluate(link => link.href);
      const manifest = await (await page.request.get(manifestUrl)).json();
      assert.equal(manifest.lang, locale.split("-")[0]);
      assert.deepEqual(manifest.shortcuts.map(item => item.name), screen.shortcuts);
      assert.deepEqual(manifest.shortcuts.map(item => {
        const params = new URL(item.url, base).searchParams;
        return [params.get("tab"), params.get("action"), params.get("focus")];
      }), [
        ["transactions", "new-expense", null],
        ["review", null, "bank"],
        ["statistics", null, null],
      ]);
      assert.equal(manifest.name, "Cents");
      for (const route of [...routes.map(tab => "/?tab=" + tab), ...manifest.shortcuts.map(item => item.url)]) {
        const url = new URL(route, base);
        assert.equal(url.origin, new URL(base).origin);
        const tab = url.searchParams.get("tab");
        assert.ok(routes.includes(tab));
        await page.goto(url.href);
        await page.locator(`.app-shell .motion-page:not([aria-hidden="true"]) ${ready[tab]}`).first().waitFor();
        await page.getByText(screen.titles[routes.indexOf(tab)], {exact: true}).filter({visible: true}).first().waitFor();
        if (url.searchParams.get("action") === "new-expense") {
          await page.getByText(screen.manual, {exact: true}).filter({visible: true}).first().waitFor();
        }
        if (url.searchParams.get("focus") === "bank") {
          await page.getByRole("region", {name: screen.bank, exact: true}).waitFor();
        }
        await page.evaluate(() => document.fonts.ready);
        for (const width of widths) {
          await page.setViewportSize({width, height: 844});
          const overflow = await page.evaluate(async () => {
            await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
            return document.documentElement.scrollWidth - window.innerWidth;
          });
          assert.ok(overflow <= 1, `${engine.name()} ${locale} ${route} at ${width}px overflows by ${overflow}px`);
        }
      }
      assert.deepEqual(errors, []);
      console.log(engine.name(), locale, "OK");
      await page.close();
    }
  } finally {
    await browser.close();
  }
}
