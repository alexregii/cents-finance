import type {Page} from "playwright/test";
import {expect, test} from "./helpers";
import {withStandaloneLedger} from "./standaloneFixture";
import {es} from "../src/shared/i18n/es";
import {en} from "../src/shared/i18n/en";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";

const languages = {es, en, fr, de};

async function checkWidth(page: Page) {
  await page.evaluate(() => document.fonts.ready);
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth))
    .toBeLessThanOrEqual(1);
}

test("login keeps language, focus and shortcuts in sync on small screens", async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  await page.goto("/");
  for (const [code, messages] of Object.entries(languages)) {
    const button = page.locator('button[lang="' + code + '"]');
    await button.focus();
    await page.keyboard.press("Enter");
    await expect(button).toHaveAttribute("aria-pressed", "true");
    await expect(button).toBeFocused();
    await expect(page.getByRole("heading", {name: messages["auth.loginTitle"], exact: true})).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("lang", code);
    const manifest = await page.locator('link[rel="manifest"]').getAttribute("href");
    expect(manifest).toBe(code === "en" ? "/manifest.webmanifest" : "/manifest." + code + ".webmanifest");
    expect((await (await page.request.get(manifest!)).json()).lang).toBe(code);
    for (const width of [320, 360, 390, 1280]) {
      await page.setViewportSize({width, height: 844});
      await checkWidth(page);
      const box = await button.boundingBox();
      expect(box?.width).toBeGreaterThanOrEqual(44);
      expect(box?.height).toBeGreaterThanOrEqual(44);
    }
    await page.reload();
    await expect(page.getByLabel(messages["auth.username"], {exact: true})).toBeVisible();
  }
});

test("passkey and password actions fit a narrow login with enlarged text", async ({page}) => {
  await page.route("**/api/auth/session/", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), passkeys_enabled: true}});
  });
  await page.setViewportSize({width: 320, height: 844});
  await page.goto("/");
  for (const [code, messages] of Object.entries(languages)) {
    await page.locator('button[lang="' + code + '"]').click();
    for (const size of ["100%", "125%", "200%"]) {
      await page.evaluate(value => { document.documentElement.style.fontSize = value; }, size);
      for (const name of [messages["auth.signInWithPasskey"], messages["auth.usePasswordInstead"]]) {
        const action = page.getByRole("button", {name, exact: true});
        await expect(action).toBeVisible();
        expect(await action.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      }
      await checkWidth(page);
    }
  }
});

test("setup adapts to longer labels without renaming the draft or creating a user", async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  await page.route("**/api/auth/session/", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), setup_required: true}});
  });
  const submissions: string[] = [];
  await page.route("**/api/auth/setup/", route => {
    submissions.push(route.request().method());
    return route.abort();
  });
  await page.setViewportSize({width: 360, height: 800});
  await page.goto("/");
  await page.evaluate(() => { document.documentElement.style.fontSize = "125%"; });
  for (const [code, messages] of Object.entries(languages)) {
    await page.locator('button[lang="' + code + '"]').click();
    await expect(page.getByRole("heading", {name: messages["auth.setupTitle"]})).toBeVisible();
    await checkWidth(page);
  }
  await page.getByRole("button", {name: de["setup.next"]}).click();
  await page.locator('input[name="account_name"]').fill("Compte épargne");
  await page.locator('input[name="opening_balance"]').fill("1.234,56");
  await page.getByRole("button", {name: "Français"}).click();
  await expect(page.getByRole("heading", {name: fr["setup.accountTitle"]})).toBeVisible();
  await expect(page.locator('input[name="account_name"]')).toHaveValue("Compte épargne");
  await expect(page.locator('input[name="opening_balance"]')).toHaveValue("1.234,56");
  await page.locator('input[name="opening_balance"]').fill("1\u202f234,56");
  await checkWidth(page);
  await page.getByRole("button", {name: fr["setup.next"]}).click();
  for (const [code, messages] of Object.entries(languages)) {
    await page.locator('button[lang="' + code + '"]').click();
    await expect(page.getByRole("heading", {name: messages["setup.securityTitle"]})).toBeVisible();
    await checkWidth(page);
  }
  expect(submissions).toEqual([]);
});

for (const [locale, amount, profile, expected] of [
  ["es", "1.234,56", "CSV genérico", 1234.56],
  ["en", "-1234.56", "Generic CSV", -1234.56],
  ["fr", "1\u202f234,56", "CSV générique", 1234.56],
  ["de", "-1.234,56", "Standard-CSV", -1234.56],
] as const) {
  test("first owner reaches the summary with a localized new ledger · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(90_000);
    await withStandaloneLedger(testInfo, "empty", async origin => {
      const text = languages[locale];
      await page.setViewportSize({width: locale === "fr" ? 360 : 390, height: 844});
      await page.goto(origin);
      await page.locator('button[lang="' + locale + '"]').click();
      await expect(page.getByRole("heading", {name: text["auth.setupTitle"]})).toBeVisible();
      const next = page.getByRole("button", {name: text["setup.next"]});
      await next.click();
      await page.getByLabel(text["auth.accountName"]).fill("Épargne · März");
      await page.getByLabel(text["auth.opening"]).fill(amount);
      await next.click();
      await page.getByLabel(text["auth.username"], {exact: true}).fill("operator");
      for (const label of [text["auth.password"], text["auth.confirmPassword"]]) {
        await page.getByLabel(label, {exact: true}).fill("E2E-only-test-password-2026!");
      }
      const submitted = page.waitForResponse(origin + "/api/auth/setup/");
      await page.getByRole("button", {name: text["auth.submitSetup"]}).click();
      expect((await submitted).ok()).toBe(true);
      const summary = page.getByRole("heading", {name: text["nav.dashboard"], exact: true});
      await expect(summary).toBeVisible();
      await page.reload();
      await expect(summary).toBeVisible();
      await checkWidth(page);
      const imports = await page.request.get(origin + "/api/imports/");
      expect((await imports.json()).profiles).toEqual([expect.objectContaining({name: profile})]);
      const data = await page.request.get(origin + "/api/bootstrap/", {headers: {Prefer: 'include="overview"'}});
      expect((await data.json()).accounts).toEqual([
        expect.objectContaining({name: "Épargne · März", balance: expected, opening_balance: expected, transaction_count: 0}),
      ]);
    });
  });
}

test("a missing language chunk cannot lock out the owner or replace a stored choice", async ({page}) => {
  await page.route("**/assets/fr-*.js", route => route.abort());
  await page.goto("/");
  await page.getByRole("button", {name: "Français"}).click();
  await expect(page.getByRole("alert")).toHaveText(es["language.loadFailed"]);
  await expect(page.getByRole("button", {name: "Español"})).toHaveAttribute("aria-pressed", "true");
  await page.evaluate(() => localStorage.setItem("app.locale.v1", "fr"));
  await page.reload();
  await expect(page.getByRole("heading", {name: "Sign in"})).toBeVisible();
  expect(await page.evaluate(() => localStorage.getItem("app.locale.v1"))).toBe("fr");
  await page.unroute("**/assets/fr-*.js");
  await page.reload();
  await expect(page.getByRole("heading", {name: "Connexion"})).toBeVisible();
});

test.describe("installed languages", () => {
  test.use({serviceWorkers: "allow"});

  test("a stopped server leaves both new languages available without exposing the ledger", async ({page}, testInfo) => {
    testInfo.setTimeout(60_000);
    await page.setViewportSize({width: 390, height: 844});
    await withStandaloneLedger(testInfo, "owner", async origin => {
      await page.goto(origin + "/?tab=accounts");
      await page.getByLabel(es["auth.username"], {exact: true}).fill("e2e-operator");
      const password = page.getByLabel(es["auth.password"], {exact: true});
      await password.fill("E2E-only-test-password-2026!");
      await password.press("Enter");
      await expect(page.locator(".accounts-view")).toBeVisible();
      await page.waitForFunction(() => navigator.serviceWorker.controller?.state === "activated");
      const paths = await page.evaluate(async () => {
        const names = (await caches.keys()).filter(name => name.startsWith("mis-cuentas-shell-"));
        return (await Promise.all(names.map(async name => (await (await caches.open(name)).keys())
          .map(request => new URL(request.url).pathname)))).flat();
      });
      expect(paths).toEqual(expect.arrayContaining(["/", "/manifest.webmanifest", "/manifest.es.webmanifest",
        "/manifest.fr.webmanifest", "/manifest.de.webmanifest"]));
      expect(paths.some(path => path.startsWith("/api/"))).toBe(false);
    });

    // The fixture has stopped its own server. Neither catalog was requested
    // by the Spanish login, so each reload must use the installed app shell.
    for (const locale of ["fr", "de"] as const) {
      const text = languages[locale];
      await page.evaluate(code => localStorage.setItem("app.locale.v1", code), locale);
      await page.reload({waitUntil: "domcontentloaded"});
      await expect(page.getByRole("heading", {name: text["auth.loginTitle"], exact: true})).toBeVisible();
      await expect(page.getByRole("button", {name: text["auth.retryConnection"]})).toBeVisible();
      await expect(page.locator("html")).toHaveAttribute("lang", locale);
      await expect(page.locator(".accounts-view")).toHaveCount(0);
      await checkWidth(page);
    }
  });
});
