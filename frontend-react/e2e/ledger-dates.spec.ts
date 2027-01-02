import {expect, openApp, test} from "./helpers";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";

test.use({timezoneId: "Asia/Tokyo", actionTimeout: 12_000});

for (const [locale, text] of Object.entries({fr, de})) {
  test("ledger dates, filters and a euro transfer while travelling · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(75_000);
    await page.setViewportSize({width: locale === "fr" ? 390 : 360, height: 844});
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    await page.route("**/api/auth/session/", async route => {
      const response = await route.fetch();
      await route.fulfill({response, json: {...await response.json(), time_zone: "America/New_York"}});
    });
    await page.clock.setFixedTime("2027-01-01T04:59:59Z");
    const snapshot = async () => (await page.request.get("/api/bootstrap/")).json();
    const before = await snapshot();
    const width = async () => {
      await page.evaluate(() => document.fonts.ready);
      expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    };
    await openApp(page, "/?tab=transactions&action=new-expense");
    const manual = page.getByRole("dialog");
    await expect(manual.locator('input[type="date"]')).toHaveValue("2026-12-31");
    await width();
    await page.keyboard.press("Escape");
    await expect(manual).toHaveCount(0);

    await page.getByRole("button", {name: text["tx.moreOptions"]}).click();
    await page.getByRole("button", {name: text["tx.registerTransfer"], exact: true}).click();
    const transfer = page.getByRole("dialog", {name: text["tx.transfers"]});
    await expect(transfer.getByLabel(text["tx.date"], {exact: true})).toHaveValue("2026-12-31");
    await transfer.getByRole("combobox", {name: text["tx.origin"], exact: true}).selectOption({label: "Cuenta diaria E2E"});
    await transfer.getByRole("combobox", {name: text["tx.destination"], exact: true}).selectOption({label: "Ahorro E2E"});
    await transfer.getByLabel(text["tx.allocAmount"], {exact: true}).fill("125,50");
    await transfer.getByLabel(text["tx.date"], {exact: true}).fill(before.metrics.start);
    await transfer.getByLabel(text["tx.concept"], {exact: true}).fill("Viaje E2E");
    await width();
    const saved = page.waitForResponse(response => response.url().endsWith("/api/transfers/"));
    await transfer.getByRole("button", {name: text["tx.registerTransfer"]}).click();
    expect((await saved).status()).toBe(201);
    await expect(transfer).toHaveCount(0);
    const after = await snapshot();
    for (const key of ["income", "expense", "total_balance"]) expect(after.metrics[key]).toBe(before.metrics[key]);
    const account = (data: typeof before, name: string) => data.accounts.find((item: {name: string}) => item.name === name);
    for (const [name, cents] of [["Cuenta diaria E2E", -12_550], ["Ahorro E2E", 12_550]] as const) {
      expect(Math.round(100 * account(after, name).balance) - Math.round(100 * account(before, name).balance)).toBe(cents);
    }

    await page.getByRole("button", {name: text["tx.filters"], exact: true}).click();
    const filters = page.getByRole("dialog", {name: text["tx.filters"]});
    const dates = filters.getByRole("combobox", {name: text["tx.dates"], exact: true});
    await expect(filters.getByRole("button", {name: text["common.close"]})).toBeFocused();
    await page.keyboard.press("Tab");
    await expect(dates).toBeFocused();
    await dates.selectOption("month");
    await expect(filters.locator('input[type="month"]')).toHaveValue("2026-12");
    await dates.selectOption("range");
    await filters.getByLabel(text["stats.from"], {exact: true}).fill("2026-12-31");
    await filters.getByLabel(text["stats.to"], {exact: true}).fill("2026-12-01");
    const apply = filters.getByRole("button", {name: text["tx.applyFilters"]});
    await expect(apply).toBeDisabled();
    await expect(filters.getByRole("alert")).toHaveText(text["tx.invalidDateRange"]);
    await filters.getByLabel(text["stats.from"], {exact: true}).fill("2026-11-30");
    await width();
    await apply.click();
    await expect(page).toHaveURL(url => url.searchParams.get("date_from") === "2026-11-30"
      && url.searchParams.get("date_to") === "2026-12-01" && !url.searchParams.has("month"));

    const savings = account(after, "Ahorro E2E");
    await openApp(page, "/?tab=accounts&account=" + savings.id);
    const statement = page.getByLabel(text["accounts.statementDate"], {exact: true});
    await expect(statement).toBeVisible();
    const day = await statement.inputValue();
    expect(day).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    await page.getByLabel(text["accounts.statementBalance"], {exact: true}).fill(savings.balance.toFixed(2).replace(".", ","));
    const checked = page.waitForResponse(response => response.url().endsWith("/reconciliations/") && response.request().method() === "POST");
    await page.getByRole("button", {name: text["accounts.checkBalance"]}).click();
    expect((await (await checked).json()).snapshot).toMatchObject({date: day, status: "reconciled", difference: 0});
    await page.reload();
    await expect(page.getByText(text["accounts.reconciled"])).toBeVisible();
    await width();
  });
}
