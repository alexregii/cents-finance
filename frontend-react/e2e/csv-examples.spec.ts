import {fileURLToPath} from "node:url";
import {expect, openApp, test} from "./helpers";
import {es} from "../src/shared/i18n/es";
import {en} from "../src/shared/i18n/en";

for (const example of [
  {locale: "es", messages: es, first: "01-enero.csv", next: "02-solapamiento-febrero.csv", duplicate: "Supermercado La Plaza"},
  {locale: "en", messages: en, first: "01-january.csv", next: "02-february-overlap.csv", duplicate: "Market Square"},
]) {
  const {locale, messages: text, first, next, duplicate} = example;
  test("published CSV examples keep six movements and EUR 962.56 after reload · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(90_000);
    await page.setViewportSize({width: testInfo.project.name === "webkit" ? 390 : 1280, height: 844});
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    const name = "CSV " + locale.toUpperCase();
    await openApp(page, "/?tab=accounts");
    await page.getByRole("button", {name: text["accounts.addAccount"]}).click();
    await page.getByLabel(text["accounts.name"], {exact: true}).fill(name);
    await page.getByLabel(text["accounts.openingBalance"], {exact: true}).fill("0");
    const created = page.waitForResponse(response => response.url().endsWith("/api/accounts/") && response.request().method() === "POST");
    await page.getByRole("button", {name: text["accounts.saveAccount"]}).click();
    const account = (await (await created).json()).account;
    expect(account.opening_balance).toBe(0);
    await expect(page.getByText(text["accounts.created"], {exact: true})).toBeVisible();

    for (const [filename, expected] of [[first, 4], [next, 2]] as const) {
      await openApp(page, "/?tab=review&focus=csv-import");
      const dialog = page.getByRole("dialog", {name: text["nav.importCsv"]});
      await dialog.locator('select[name="account"]').selectOption(String(account.id));
      await dialog.locator('select[name="profile"]').selectOption({label: "CSV E2E"});
      await dialog.locator('input[type="file"]').setInputFiles(fileURLToPath(new URL("../../examples/csv/" + filename, import.meta.url)));
      const uploaded = page.waitForResponse(response => response.url().endsWith("/api/imports/upload/"));
      await dialog.getByRole("button", {name: text["review.uploadCsv"]}).click();
      const batch = (await (await uploaded).json()).batch;
      await dialog.getByRole("button", {name: text["review.reviewBatch"]}).click();
      const rows = page.locator('[data-review-item^="csv:"]');
      await expect(rows).toHaveCount(filename === first ? 4 : 3);
      await page.getByRole("button", {name: text["review.moreOptions"]}).click();
      await page.getByRole("button", {name: text["review.confirmReady"]}).click();
      const imported = page.waitForResponse(response => response.url().endsWith("/api/imports/" + batch.id + "/confirm/"));
      await page.getByRole("button", {name: text["review.confirmSafeBatch"]}).click();
      expect((await (await imported).json()).imported).toBe(expected);
      if (filename === next) {
        await expect(rows).toHaveCount(1);
        await page.keyboard.press("Escape");
        const repeated = rows.filter({hasText: duplicate});
        await repeated.locator("[data-review-decision-action]").click();
        await repeated.getByRole("button", {name: text["review.skipThisRow"]}).click();
        await expect(repeated).toHaveCount(0);
      }
    }

    await openApp(page, "/?tab=accounts");
    await page.reload();
    const card = page.locator(".account-card").filter({hasText: name});
    await expect(card).toContainText(locale === "es" ? "962,56" : "962.56");
    await expect(card).toContainText(text["accounts.movementMany"].replace("{count}", "6"));
    const snapshot = await page.request.get("/api/bootstrap/", {headers: {Prefer: 'include="overview"'}});
    expect(snapshot.ok()).toBe(true);
    const {accounts} = await snapshot.json();
    expect(accounts.find((item: {id: number}) => item.id === account.id)).toMatchObject({
      transaction_count: 6, balance: 962.56, opening_balance: 0,
    });
  });
}
