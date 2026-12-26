import {expect, test} from "./helpers";
import {es} from "../src/shared/i18n/es";
import {en} from "../src/shared/i18n/en";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";

// Model only the redirect. Login, the ledger and the CSV dialog use the local server.
for (const [locale, text] of Object.entries({es, en, fr, de})) {
  test("bank return survives sign-in once and offers CSV · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(75_000);
    await page.setViewportSize({width: locale === "en" ? 1280 : locale === "de" ? 360 : 390, height: 844});
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    const bankActions: string[] = [];
    page.on("request", request => {
      const {pathname} = new URL(request.url());
      if (request.method() !== "GET" && pathname.startsWith("/api/bank-") && pathname !== "/api/bank-connections/sync/auto/") {
        bankActions.push(pathname);
      }
    });
    const params = new URLSearchParams({
      tab: "accounts", bank_notice: "connected", bank_result: "connected",
      bank_linked: "1", bank_skipped_currency: "1", bank_skipped_other: "0",
      bank_message: "Untrusted callback string", source: "fixture",
    });
    const success = page.getByText(text["accounts.return.connected"], {exact: false});
    await page.goto("/?" + params + "#bank-connections");
    await expect(page.getByRole("heading", {name: text["auth.loginTitle"], exact: true})).toBeVisible();
    await expect(success).toHaveCount(0);
    await page.getByLabel(text["auth.username"], {exact: true}).fill("e2e-operator");
    const password = page.getByLabel(text["auth.password"], {exact: true});
    await password.fill("E2E-only-test-password-2026!");
    const signedIn = page.waitForResponse(response => response.url().endsWith("/api/auth/login/"));
    await password.press("Enter");
    expect((await signedIn).status()).toBe(200);
    await expect(success).toBeVisible();
    await expect(page.locator("body")).not.toContainText("Untrusted callback string");
    await expect(page.locator("body")).toContainText(text["accounts.return.linked"].replace("{linked}", "1").replace("{total}", "2"));
    await expect(page.locator("body")).toContainText(text["accounts.return.skippedCurrency"].replace("{count}", "1"));
    await expect(page).toHaveURL(url => !Array.from(url.searchParams.keys()).some(key => key.startsWith("bank_"))
      && url.searchParams.get("source") === "fixture" && url.hash === "#bank-connections");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1);
    await page.reload();
    await expect(page.locator(".account-card").first()).toBeVisible();
    await expect(success).toHaveCount(0);

    await page.goto("/?tab=accounts&bank_notice=error&bank_result=empty");
    await expect(page.getByText(text["accounts.return.empty"], {exact: false})).toBeVisible();
    const csv = page.getByRole("button", {name: text["accounts.return.csv"]});
    await csv.focus();
    await csv.press("Enter");
    await expect(page.getByRole("dialog", {name: text["nav.importCsv"]})).toBeVisible();
    expect(bankActions).toEqual([]);
  });
}
