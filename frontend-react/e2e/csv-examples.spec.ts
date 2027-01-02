import {fileURLToPath} from "node:url";
import {expect, openApp, test} from "./helpers";
import type {Page} from "playwright/test";
import {es, type MessageKey} from "../src/shared/i18n/es";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";
import {en} from "../src/shared/i18n/en";

type Labels = Record<MessageKey, string>;

async function createDestination(page: Page, text: Labels, name: string) {
  await openApp(page, "/?tab=accounts");
  await page.getByRole("button", {name: text["accounts.addAccount"]}).click();
  await page.getByLabel(text["accounts.name"], {exact: true}).fill(name);
  await page.getByLabel(text["accounts.openingBalance"], {exact: true}).fill("0");
  const created = page.waitForResponse(response => response.url().endsWith("/api/accounts/") && response.request().method() === "POST");
  await page.getByRole("button", {name: text["accounts.saveAccount"]}).click();
  const account = (await (await created).json()).account;
  expect(account.opening_balance).toBe(0);
  await expect(page.getByText(text["accounts.created"], {exact: true})).toBeVisible();
  // The save message precedes the refreshed account list. Continue through
  // Accounts once the destination exists, without unloading its pending reads.
  await expect(page.locator(".account-card").filter({hasText: name})).toBeVisible();
  return account;
}

async function openUpload(page: Page, text: Labels, first: boolean) {
  if (first) {
    const section = page.getByRole("region", {name: text["accounts.importsTitle"]});
    await section.getByRole("button", {name: text["nav.importCsv"], exact: true}).click();
  } else {
    await openApp(page, "/?tab=review&focus=csv-import");
  }
  return page.getByRole("dialog", {name: text["nav.importCsv"]});
}

async function pendingAfterWrite(page: Page, batchId: number, count: number) {
  // The list removes rows optimistically. Finish the follow-up read before navigating away.
  const refreshed = await page.waitForResponse(response => new URL(response.url()).pathname === "/api/imports/" + batchId + "/rows/");
  expect((await refreshed.json()).results).toHaveLength(count);
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(count);
}

async function confirmBatch(page: Page, text: Labels, batchId: number, count: number, expected: number) {
  const dialog = page.getByRole("dialog", {name: text["nav.importCsv"]});
  await dialog.getByRole("button", {name: text["review.reviewBatch"]}).click();
  const rows = page.locator('[data-review-item^="csv:"]');
  await expect(rows).toHaveCount(count);
  await page.getByRole("button", {name: text["review.moreOptions"]}).click();
  const action = (page.viewportSize()?.width ?? 0) >= 1024
    ? text[expected === 1 ? "review.checkOne" : "review.checkMany"].replace("{count}", String(expected))
    : text["review.confirmReady"];
  await page.getByRole("button", {name: action}).click();
  const imported = page.waitForResponse(response => response.url().endsWith("/api/imports/" + batchId + "/confirm/"));
  const refreshed = pendingAfterWrite(page, batchId, count - expected);
  await page.getByRole("button", {name: text["review.confirmSafeBatch"].replace("{count}", String(expected))}).click();
  expect((await (await imported).json()).imported).toBe(expected);
  await refreshed;
}

async function skipDuplicate(page: Page, text: Labels, batchId: number, description: string) {
  await page.keyboard.press("Escape");
  const repeated = page.locator('[data-review-item^="csv:"]').filter({hasText: description});
  await repeated.locator("[data-review-decision-action]").click();
  await Promise.all([
    pendingAfterWrite(page, batchId, 0),
    repeated.getByRole("button", {name: text["review.skipThisRow"]}).click(),
  ]);
}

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
    const account = await createDestination(page, text, name);

    for (const [filename, expected] of [[first, 4], [next, 2]] as const) {
      const dialog = await openUpload(page, text, filename === first);
      await dialog.locator('select[name="account"]').selectOption(String(account.id));
      await dialog.locator('select[name="profile"]').selectOption({label: "CSV E2E"});
      await dialog.locator('input[type="file"]').setInputFiles(fileURLToPath(new URL("../../examples/csv/" + filename, import.meta.url)));
      const uploaded = page.waitForResponse(response => response.url().endsWith("/api/imports/upload/"));
      await dialog.getByRole("button", {name: text["review.uploadCsv"]}).click();
      const batch = (await (await uploaded).json()).batch;
      await confirmBatch(page, text, batch.id, filename === first ? 4 : 3, expected);
      if (filename === next) await skipDuplicate(page, text, batch.id, duplicate);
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

async function importState(page: Page) {
  const response = await page.request.get("/api/imports/");
  expect(response.ok()).toBe(true);
  const {profiles, batches} = await response.json();
  return {profiles, batches: batches.map((item: {id: number}) => item.id)};
}

// Cross language and file format deliberately. The statement, never the UI, sets date order.
for (const [locale, text, template, duplicate] of [
  ["fr", fr, "de", "Erstattung vom Markt"],
  ["de", de, "es", "Devolución del mercado"],
  ["en", en, "fr", "Remboursement du marché"],
] as const) {
  test("european " + template + " statement previews and books EUR 1134.73 exactly once · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(100_000);
    await page.setViewportSize({width: locale === "de" ? 360 : locale === "fr" ? 390 : 1280, height: 844});
    await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
    const name = "Europe " + template.toUpperCase();
    const account = await createDestination(page, text, name);
    const initial = await importState(page);
    for (const file of ["01", "02", "again"]) {
      const dialog = await openUpload(page, text, file === "01");
      const destination = dialog.locator('select[name="account"]');
      await destination.selectOption(String(account.id));
      await dialog.getByRole("button", {name: text["review.eu.detect"]}).click();
      const part = file === "01" ? "01" : "02";
      const path = "../../examples/csv/eu/" + template + "-v1-" + part + ".csv";
      await dialog.locator('input[type="file"]').setInputFiles(fileURLToPath(new URL(path, import.meta.url)));
      const before = await importState(page);
      const response = page.waitForResponse(r => r.url().endsWith("/api/imports/preview/"));
      await dialog.getByRole("button", {name: text["review.eu.preview"]}).click();
      const preview = await response;
      expect(preview.status()).toBe(200);
      expect(preview.headers()["cache-control"]).toContain("no-store");
      expect((await preview.json()).inspection.layout.format).toBe(template + "-v1");
      const heading = dialog.getByRole("heading", {name: text[`review.eu.${template}`]});
      await expect(heading).toBeFocused();
      const sample = dialog.getByRole("region", {name: text[`review.eu.${template}`]});
      await expect(sample.getByRole("listitem")).toHaveCount(3);
      await expect(sample).toContainText(name);
      await expect(sample.locator("time").first()).toHaveAttribute("datetime", part === "01" ? "2025-12-29" : "2025-12-31");
      for (const key of ["review.eu.dateOrder", "review.eu.fees", "review.eu.split"] as const) {
        await expect(sample.getByText(text[key], {exact: true})).toHaveCount(part === "01" ? 0 : 1);
      }
      const save = dialog.getByRole("button", {name: text["review.eu.save"]});
      await expect(save).toBeDisabled();
      expect(await importState(page)).toEqual(before);
      const consent = dialog.getByRole("checkbox", {name: text["review.eu.confirm"]});
      await consent.focus();
      await page.keyboard.press("Space");
      await expect(save).toBeEnabled();
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      const submitted = page.waitForResponse(r => r.url().endsWith("/api/imports/upload/"));
      await save.click();
      const upload = await submitted;
      expect(upload.status()).toBe(201);
      const {batch} = await upload.json();
      expect(batch).toMatchObject({account: {id: account.id}, profile: null, pending_count: 3});
      if (file === "again") {
        const response = await page.request.get("/api/imports/" + batch.id + "/rows/?status=pending");
        const rows = (await response.json()).results;
        expect(rows.map((row: {possible_duplicate: boolean}) => row.possible_duplicate)).toEqual([true, true, true]);
        break;
      }
      await confirmBatch(page, text, batch.id, 3, file === "01" ? 3 : 2);
      if (file === "02") await skipDuplicate(page, text, batch.id, duplicate);
    }
    await openApp(page, "/?tab=accounts");
    await page.reload();
    await expect(page.locator(".account-card").filter({hasText: name})).toContainText(text["accounts.movementMany"].replace("{count}", "5"));
    const snapshot = await page.request.get("/api/bootstrap/", {headers: {Prefer: 'include="overview"'}});
    expect((await snapshot.json()).accounts.find((item: {id: number}) => item.id === account.id)).toMatchObject({
      transaction_count: 5, balance: 1134.73, opening_balance: 0,
    });
    expect((await importState(page)).profiles).toEqual(initial.profiles);
  });
}

test("a missing upload receipt refreshes the committed batch without resubmitting the file", async ({page}) => {
  await openApp(page, "/?tab=review&focus=csv-import");
  const dialog = page.getByRole("dialog", {name: es["nav.importCsv"]});
  const before = await importState(page);
  const input = dialog.locator('input[type="file"]');
  await dialog.getByRole("button", {name: es["review.eu.detect"]}).click();
  await input.setInputFiles(fileURLToPath(new URL("../../examples/csv/eu/es-v1-01.csv", import.meta.url)));
  const preview = dialog.getByRole("button", {name: es["review.eu.preview"]});
  await preview.click();
  await dialog.getByRole("checkbox", {name: es["review.eu.confirm"]}).check();
  // Keep the browser's real multipart body. Drop only the response after Rust commits.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (...args) => {
      const response = await fetch(...args);
      if (response.status === 201 && response.url.endsWith("/api/imports/upload/")) {
        await response.arrayBuffer();
        throw new TypeError("Connection closed");
      }
      return response;
    };
  });
  const uploaded = page.waitForResponse(response => response.url().endsWith("/api/imports/upload/"));
  const refreshed = page.waitForResponse(response => response.url().endsWith("/api/imports/"));
  await dialog.getByRole("button", {name: es["review.eu.save"]}).click();
  const receipt = await uploaded;
  expect(receipt.status()).toBe(201);
  const saved = (await receipt.json()).batch.id;
  await expect(dialog.getByRole("alert")).toHaveText(es["review.csvUploadUncertain"]);
  expect((await (await refreshed).json()).batches.map((item: {id: number}) => item.id)).toContain(saved);
  await expect(input).toHaveValue("");
  await expect(preview).toBeDisabled();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await page.reload();
  await expect(page.locator(".review-page")).toBeVisible();
  expect((await importState(page)).batches.filter((id: number) => !before.batches.includes(id))).toEqual([saved]);
});

test("a late currency error, cancellation and private preview save no CSV batch", async ({page}) => {
  await page.addInitScript(() => localStorage.setItem("app.preferences.v1", JSON.stringify({version: 1, theme: "basalt", privacyMode: true})));
  await page.setViewportSize({width: 360, height: 800});
  await openApp(page, "/?tab=review&focus=csv-import");
  const dialog = page.getByRole("dialog", {name: es["nav.importCsv"]});
  await dialog.getByRole("button", {name: es["review.eu.detect"]}).click();
  const file = dialog.locator('input[type="file"]');
  const before = await importState(page);
  const preview = dialog.getByRole("button", {name: es["review.eu.preview"]});
  const csv = "Fecha;Concepto;Importe;Divisa\n20/01/2026;A;512,34;EUR\n21/01/2026;B;-4;EUR\n22/01/2026;C;6;EUR\n23/01/2026;Hidden merchant;5;";
  for (const currency of ["USD", "EUR"]) {
    await file.setInputFiles({name: "prueba.csv", mimeType: "text/csv", buffer: Buffer.from(csv + currency)});
    await preview.click();
    if (currency === "USD") {
      const problem = dialog.getByRole("alert");
      await expect(problem).toContainText("Fila 5");
      await expect(problem).toContainText(es["review.eu.problem.currency"]);
      await expect(problem).not.toContainText("Hidden merchant");
    }
  }
  const sample = dialog.getByRole("region", {name: es["review.eu.es"]});
  await expect(sample).toContainText(es["review.eu.sample"].replace("{shown}", "3").replace("{total}", "4"));
  await expect(sample).not.toContainText("Hidden merchant");
  await expect(sample).toContainText("••••");
  expect(await sample.innerHTML()).not.toContain("512");
  await dialog.getByRole("checkbox", {name: es["review.eu.confirm"]}).check();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  expect(await importState(page)).toEqual(before);
});

test("ajusta la cabecera y comprueba todo el extracto sin cambiar el saldo", async ({page}) => {
  await page.setViewportSize({width: 360, height: 800});
  const account = await createDestination(page, es, "Cuenta del extracto");
  const dialog = await openUpload(page, es, true);
  await dialog.locator('select[name="account"]').selectOption(String(account.id));
  await dialog.getByRole("button", {name: es["review.eu.detect"]}).click();
  const csv = [
    "Extracto mensual", "Cuenta en euros", "Fecha valor;Importe;Concepto;Divisa;Fecha operación",
    "01/04/2026;10,00;Compra;EUR;31/03/2026", "01/04/2026;10;Billete;EUR;01/04/2026", "",
    "02/04/2026;10.00;Mercado;EUR;02/04/2026", "03/04/2026;-5;Reembolso;EUR;03/04/2026",
  ].join("\r\n");
  await dialog.locator('input[type="file"]').setInputFiles({name: "marzo.csv", mimeType: "text/csv", buffer: Buffer.from(csv)});
  await dialog.getByRole("button", {name: es["review.eu.preview"]}).click();
  await dialog.getByRole("button", {name: "Usar la fila 3 como cabecera"}).click();
  const consent = dialog.getByRole("checkbox", {name: es["review.eu.confirm"]});
  await consent.check();
  await dialog.getByRole("button", {name: es["review.eu.columns"]}).click();
  const columns = page.getByRole("dialog", {name: es["review.eu.columns"]});
  await expect(columns.getByLabel(es["review.eu.header"])).toHaveValue("3");
  await columns.getByRole("combobox", {name: es["review.eu.sign"], exact: true}).selectOption("invert");
  await expect(columns.getByText("Neto del archivo").locator("..")).toContainText("-25,00");
  await columns.getByRole("button", {name: es["review.eu.preview"]}).click();
  await expect(consent).not.toBeChecked();
  const region = dialog.getByRole("region", {name: es["review.eu.es"]});
  await expect(region).toContainText("4 válidas · 0 bloqueadas · 3 omitidas");
  await expect(region).toContainText("Líneas en blanco omitidas · 6");
  await expect(region.locator("time").first()).toHaveAttribute("datetime", "2026-03-31");
  await expect(region.locator("time").nth(1)).toHaveAttribute("datetime", "2026-04-01");
  await region.getByRole("button", {name: es["review.eu.check"]}).click();
  const check = page.getByRole("dialog", {name: es["review.eu.check"]});
  await check.getByLabel("Saldo inicial").fill("25");
  await check.getByLabel("Saldo final").fill("0");
  await check.getByLabel(es["review.eu.complete"]).check();
  await expect(check).toContainText(es["review.eu.balanced"]);
  expect(await check.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await check.getByRole("button", {name: es["review.eu.preview"]}).click();
  await expect(region).toContainText(es["review.eu.balanced"]);
  await consent.check();
  const saved = page.waitForResponse(response => response.url().endsWith("/api/imports/upload/"));
  await dialog.getByRole("button", {name: es["review.eu.save"]}).click();
  const {batch} = await (await saved).json();
  expect(batch).toMatchObject({account: {id: account.id}, profile: null, pending_count: 4});
  const rows = await page.request.get("/api/imports/" + batch.id + "/rows/?status=pending");
  expect((await rows.json()).results.map((r: {row_number: number; kind: string; amount: number}) =>
    [r.row_number, r.kind, r.amount])).toEqual([[4, "expense", 10], [5, "expense", 10], [7, "expense", 10], [8, "income", 5]]);
  const accounts = await page.request.get("/api/bootstrap/", {headers: {Prefer: 'include="overview"'}});
  expect((await accounts.json()).accounts.find((a: {id: number}) => a.id === account.id)).toMatchObject({balance: 0});
});
