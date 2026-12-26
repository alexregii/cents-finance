import {DatabaseSync} from "node:sqlite";
import type {Page, TestInfo} from "playwright/test";
import {e2eApiPort, expect, openApp, test} from "./helpers";
import {isLinkOrJunction, workerDatabase} from "./backend-tools.mjs";
import {es, type MessageKey} from "../src/shared/i18n/es";
import {en} from "../src/shared/i18n/en";
import {fr} from "../src/shared/i18n/fr";
import {de} from "../src/shared/i18n/de";

type Source = "bank" | "csv";
type Labels = Record<MessageKey, string>;

async function prepare(page: Page, testInfo: TestInfo, source: Source, locale: string,
  conditions: {priority?: number; account?: number | null; match_mode?: string; description?: string} = {}) {
  const bank = source === "bank";
  const description = bank ? "Compra bancaria confirmable E2E" : "Compra CSV pendiente E2E";
  if (bank) {
    // The disposable seed has no uncategorized bank expense. Change only this worker's known fixture.
    const path = workerDatabase(e2eApiPort(testInfo));
    expect(isLinkOrJunction(path)).toBe(false);
    const db = new DatabaseSync(path);
    try {
      const result = db.prepare("UPDATE ledger_banktransaction SET category_id=NULL WHERE id=2 AND remote_id='review-triage-confirm-e2e' AND description=?").run(description);
      expect(result.changes).toBe(1);
    } finally {
      db.close();
    }
  }
  await page.addInitScript(lang => localStorage.setItem("app.locale.v1", lang), locale);
  await openApp(page, "/?tab=accounts");
  await expect(page.locator(".accounts-view")).toBeVisible();
  const csrf = (await page.context().cookies()).find(({name}) => name === "csrftoken")!.value;
  const post = async (path: string, data: object) => {
    const response = await page.request.post(path, {headers: {"X-CSRFToken": csrf}, data});
    expect(response.ok()).toBe(true);
    return response.json();
  };
  const rule = {account: 1, category: 4, description, kind: "expense", active: true, priority: 1,
    match_mode: "exact", amount_min: "10.00", amount_max: "20.00", ...conditions};
  const ruleId = (await post("/api/category-rules/", rule)).rule.id;
  const row = async () => {
    const response = await page.request.get(bank ? "/api/bank-review/" : "/api/imports/2/rows/?page=1&status=pending",
      {headers: {Prefer: 'include="review"'}});
    expect(response.ok()).toBe(true);
    return (await response.json())[bank ? "rows" : "results"].find((item: {id: number}) => item.id === 2);
  };
  const snapshot = async () => {
    const response = await page.request.get("/api/bootstrap/", {headers: {Prefer: 'include="overview"'}});
    expect(response.ok()).toBe(true);
    return (await response.json()).accounts.map(({id, balance, transaction_count}: {id: number; balance: number; transaction_count: number}) =>
      [id, balance, transaction_count]);
  };
  const history = async () => (await (await page.request.get("/api/category-rule-applications/")).json()).applications;
  const before = await snapshot();
  const pending = await row();
  expect(pending).toMatchObject({amount: 12.50, category: null, status: "pending", category_suggestion: {source: "rule", rule_id: ruleId}});
  const version = pending.category_rule_matches[0].review_version;
  expect(version).toMatch(/^[a-f0-9]{64}$/);
  expect(await history()).toHaveLength(0);
  const card = page.locator('[data-review-item="' + source + ':2"]');
  await openApp(page, "/?tab=review&focus=" + (bank ? "bank-review" : "csv-review&batch=2"));
  await expect(card).toContainText(description);
  return {ruleId, rule, before, version, card, row, snapshot, history, post};
}

async function apply(page: Page, text: Labels, source: Source, context: Awaited<ReturnType<typeof prepare>>, status = 200) {
  const {ruleId, version, card, rule} = context;
  await expect(card).toContainText(text["review.suggestion.title"].replace("{category}", "Vivienda E2E"));
  await expect(card).toContainText(text["review.suggestion.why.exact"].replace("{description}", rule.description));
  const accept = card.getByRole("button", {name: text["review.suggestion.accept"]});
  await accept.focus();
  const response = page.waitForResponse(r => r.url().endsWith("/api/category-rules/" + ruleId + "/review/"));
  await page.keyboard.press("Enter");
  const change = await response;
  expect(change.status()).toBe(status);
  expect(change.request().postDataJSON()).toEqual({rows: [{source, id: 2, version, suggestion: true}]});
  if (status === 200) {
    expect((await change.json()).result).toMatchObject({total: 1, transactions: 0});
    await expect(accept).toHaveCount(0);
    expect(await context.row()).toMatchObject({category: {id: 4}, amount: 12.50, status: "pending", category_suggestion: null});
    expect(await context.snapshot()).toEqual(context.before);
  }
}

for (const [source, locale, text, width] of [["bank", "es", es, 360], ["csv", "en", en, 1280], ["csv", "fr", fr, 390]] as const) {
  test("a single " + source + " rule is optional and reversible after reload · " + locale, async ({page}, testInfo) => {
    testInfo.setTimeout(60_000);
    await page.setViewportSize({width, height: 844});
    const context = await prepare(page, testInfo, source, locale);
    const {card, row, post, snapshot, before, history} = context;
    const dismiss = card.getByRole("button", {name: text["review.suggestion.ignore"]});
    await expect(dismiss).toBeVisible();
    await expect(page.locator(".review-page")).toHaveAttribute("data-review-rows-ready", "true");
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);
    await dismiss.click();
    await expect(dismiss).toHaveCount(0);
    await expect(card).toBeVisible();
    expect(await row()).toMatchObject({amount: 12.50, category: null, status: "pending"});
    expect(await history()).toHaveLength(0);
    await page.reload();
    await apply(page, text, source, context);
    const first = (await history())[0];
    expect(first).toMatchObject({rule_id: context.ruleId, total: 1, status: "completed", reversible: true});
    const receipt = page.getByRole("dialog", {name: text["review.rulesResult"]});
    await expect(receipt.getByRole("status")).toContainText(text["review.rulesChangedOne"]);
    await receipt.getByRole("button", {name: text["common.undo"], exact: true}).click();
    await expect(receipt.getByRole("status")).toContainText(text["review.rulesUndoAll"]);
    await receipt.getByRole("button", {name: text["dashboard.done"]}).click();
    await expect(card.getByRole("button", {name: text["review.suggestion.accept"]})).toBeVisible();
    expect(await row()).toMatchObject({amount: 12.50, category: null, status: "pending"});
    expect((await history())[0]).toMatchObject({id: first.id, status: "undone", reversible: false});
    await apply(page, text, source, context);
    await page.getByRole("button", {name: text["review.suggestion.history"]}).click();
    const panel = page.locator(".rule-application-history");
    await expect(panel).toBeFocused();
    await expect(panel).toBeInViewport();
    expect(decodeURIComponent(page.url())).not.toContain(context.rule.description);
    await page.reload();
    const latest = page.locator(".rule-application-history .list-card").first();
    await expect(latest).toContainText(context.rule.description);
    await expect(panel).toBeFocused();
    await expect(latest).toBeInViewport();
    const changed = locale === "fr";
    if (changed) await post("/api/import-rows/2/category/", {category: 5});
    await latest.getByRole("button", {name: text["settings.rules.undoApply"]}).click();
    await expect(latest).toContainText(text[changed ? "settings.rules.hist.partial" : "settings.rules.hist.undone"]);
    expect(await row()).toMatchObject({amount: 12.50, status: "pending", category: changed ? {id: 5} : null});
    expect((await history())[0]).toMatchObject({status: changed ? "partial" : "undone", reversible: false});
    expect(await snapshot()).toEqual(before);
    await page.goBack();
    await expect(card).toContainText(context.rule.description);
    if (changed) {
      await expect(card).toContainText("Ocio E2E");
      await expect(card.getByRole("button", {name: text["review.suggestion.accept"]})).toHaveCount(0);
    } else {
      await expect(card.getByRole("button", {name: text["review.suggestion.accept"]})).toBeVisible();
    }
  });
}

test("a conflicting rule arriving after display blocks acceptance without exposing the amount · de", async ({page}, testInfo) => {
  await page.addInitScript(() => localStorage.setItem("app.preferences.v1", JSON.stringify({version: 1, theme: "basalt", privacyMode: true})));
  await page.setViewportSize({width: 360, height: 800});
  const context = await prepare(page, testInfo, "bank", "de");
  const {card, post, rule, row, history, before, snapshot} = context;
  await expect(card.getByRole("button", {name: de["review.suggestion.accept"]})).toBeVisible();
  await expect(card).not.toContainText(/12,50|10,00|20,00/);
  await post("/api/category-rules/", {...rule, category: 5, description: "Compra", match_mode: "contains"});
  await apply(page, de, "bank", context, 409);
  const receipt = page.getByRole("dialog", {name: de["review.rulesResult"]});
  await expect(receipt.getByRole("alert")).toContainText(de["review.rulesStale"]);
  await expect(receipt.getByRole("alert")).toBeFocused();
  await expect(receipt).not.toContainText(/12,50|10,00|20,00/);
  await receipt.getByRole("button", {name: de["dashboard.done"]}).click();
  await expect(card.getByRole("button", {name: de["review.suggestion.accept"]})).toHaveCount(0);
  expect(await row()).toMatchObject({amount: 12.50, category: null, status: "pending", category_suggestion: null});
  expect(await history()).toHaveLength(0);
  expect(await snapshot()).toEqual(before);
});


async function correct(page: Page, card: ReturnType<Page["locator"]>) {
  const change = card.getByRole("button", {name: es["review.suggestion.change"]});
  await change.focus();
  await page.keyboard.press("Enter");
  const input = card.getByRole("combobox");
  await expect(input).toBeFocused();
  await input.fill("Ocio E2E");
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", {name: "Categoría: Ocio E2E"})).toBeFocused();
  await expect(card.getByRole("button", {name: es["review.suggestion.accept"]})).toHaveCount(0);
  await card.getByRole("button", {name: /Más detalles/}).click();
  await expect(card.getByRole("checkbox", {name: es["review.rememberCategory"]})).toHaveCount(0);
}

for (const [source, account] of [["bank", 1], ["csv", null]] as const) {
  test("correcting an exact " + source + " match keeps the existing scope and limits", async ({page}, testInfo) => {
    await page.setViewportSize({width: 360, height: 800});
    const {card, rule, ruleId, row, history, before, snapshot} = await prepare(page, testInfo, source, "es", {account, priority: 0});
    const mutations: string[] = [];
    page.on("request", r => {
      if (r.method() !== "GET" && r.url().includes("/api/category-rules/")) mutations.push(r.method());
    });
    await correct(page, card);
    const action = es[account ? "review.suggestion.editOne" : "review.suggestion.editAll"];
    await card.getByRole("button", {name: action}).click();
    const dialog = page.getByRole("dialog", {name: es["settings.rules.titleEdit"]});
    await expect(dialog.getByLabel(es["settings.rules.textLabel"])).toHaveValue(rule.description);
    await expect(dialog.getByLabel(es["settings.rules.accountOpt"])).toHaveValue(account ? String(account) : "");
    await expect(dialog.getByLabel(es["settings.rules.matchLabel"])).toHaveValue("exact");
    await expect(dialog.getByLabel(es["settings.rules.priorityLabel"])).toHaveValue("0");
    const category = dialog.getByRole("combobox", {name: es["planning.forms.category"], exact: true});
    await expect(category).toHaveValue("4");
    expect(decodeURIComponent(page.url())).not.toContain(rule.description);
    expect(mutations).toEqual([]);
    await category.selectOption("5");
    const save = page.waitForResponse(r => r.url().endsWith("/api/category-rules/" + ruleId + "/") && r.request().method() === "PATCH");
    await dialog.getByRole("button", {name: es["settings.rules.save"]}).click();
    expect((await save).ok()).toBe(true);
    await expect(dialog).toHaveCount(0);
    const pending = await row();
    expect(pending).toMatchObject({category: null, status: "pending", amount: 12.50, category_suggestion: {rule_id: ruleId}});
    expect(pending.category_rule_matches).toMatchObject([{id: ruleId, account_id: account, category: {id: 5}, priority: 0, amount_min: 10, amount_max: 20}]);
    expect(mutations).toEqual(["PATCH"]);
    expect(await history()).toHaveLength(0);
    expect(await snapshot()).toEqual(before);
  });
}

test("correcting a previously accepted rule opens the saved conditions even without another application version", async ({page}, testInfo) => {
  const context = await prepare(page, testInfo, "csv", "es");
  const {card, row, rule, history, snapshot, before} = context;
  await apply(page, es, "csv", context);
  const receipt = page.getByRole("dialog", {name: es["review.rulesResult"]});
  await receipt.getByRole("button", {name: es["dashboard.done"]}).click();
  expect((await row()).category_rule_matches[0].review_version).toBeUndefined();
  await card.getByRole("button", {name: "Categoría: Vivienda E2E"}).click();
  await card.getByRole("combobox").fill("Ocio E2E");
  await page.keyboard.press("Enter");
  await expect(card.getByRole("button", {name: "Categoría: Ocio E2E"})).toBeVisible();
  await card.getByRole("button", {name: /Más detalles/}).click();
  await expect(card.getByRole("button", {name: es["tx.createRuleButton"]})).toHaveCount(0);
  await card.getByRole("button", {name: es["review.suggestion.editOne"]}).click();
  const dialog = page.getByRole("dialog", {name: es["settings.rules.titleEdit"]});
  await expect(dialog.getByLabel(es["settings.rules.textLabel"])).toHaveValue(rule.description);
  await expect(dialog.getByLabel(es["settings.rules.accountOpt"])).toHaveValue("1");
  await expect(dialog.getByRole("combobox", {name: es["planning.forms.category"], exact: true})).toHaveValue("4");
  expect((await row()).category.id).toBe(4);
  expect(await history()).toHaveLength(1);
  expect(await snapshot()).toEqual(before);
});

test("correcting a broader match prepares a new rule limited to this description and account", async ({page}, testInfo) => {
  const {card, row, history, before, snapshot} = await prepare(page, testInfo, "csv", "es",
    {description: "Compra", match_mode: "starts_with", account: null});
  await correct(page, card);
  await card.getByRole("button", {name: es["tx.createRuleButton"]}).click();
  const dialog = page.getByRole("dialog", {name: es["settings.rules.titleNew"]});
  await expect(dialog.getByLabel(es["settings.rules.textLabel"])).toHaveValue("Compra CSV pendiente E2E");
  await expect(dialog.getByLabel(es["settings.rules.accountOpt"])).toHaveValue("1");
  await expect(dialog.getByLabel(es["settings.rules.matchLabel"])).toHaveValue("exact");
  await expect(dialog.getByLabel(es["settings.cat.type"])).toHaveValue("expense");
  await expect(dialog.getByRole("combobox", {name: es["planning.forms.category"], exact: true})).toHaveValue("5");
  expect(decodeURIComponent(page.url())).not.toContain("Compra");
  expect((await row()).category_rule_matches).toHaveLength(1);
  const save = page.waitForResponse(r => r.url().endsWith("/api/category-rules/") && r.request().method() === "POST");
  await dialog.getByRole("button", {name: es["settings.rules.save"]}).click();
  expect((await save).ok()).toBe(true);
  await expect(dialog).toHaveCount(0);
  // Both rules now apply and disagree. Leave the row in manual review.
  expect(await row()).toMatchObject({amount: 12.50, category: null, status: "pending", category_suggestion: null,
    category_rule_matches: [{account_id: null, category: {id: 4}}, {account_id: 1, match_mode: "exact", category: {id: 5}}]});
  expect(await history()).toHaveLength(0);
  expect(await snapshot()).toEqual(before);
});

test("undo remains available while a committed bank row is still being reread", async ({page}, testInfo) => {
  const context = await prepare(page, testInfo, "bank", "es");
  const {promise, resolve} = Promise.withResolvers<void>();
  const {promise: started, resolve: markStarted} = Promise.withResolvers<void>();
  await page.route("**/api/bank-review/", async route => {
    const response = await route.fetch();
    markStarted();
    await promise;
    await route.fulfill({response});
  }, {times: 1});
  try {
    await apply(page, es, "bank", context);
    await started;
    const receipt = page.getByRole("dialog", {name: es["review.rulesResult"]});
    await receipt.getByRole("button", {name: es["common.undo"], exact: true}).click();
    await expect(receipt.getByRole("status")).toContainText(es["review.rulesUndoAll"]);
    await receipt.getByRole("button", {name: es["dashboard.done"]}).click();
    await expect(context.card.getByRole("button", {name: es["review.suggestion.accept"]})).toBeVisible();
  } finally {
    resolve();
    await page.unrouteAll({behavior: "wait"});
  }
  expect(await context.row()).toMatchObject({amount: 12.50, category: null, status: "pending"});
  expect(await context.snapshot()).toEqual(context.before);
});

test("clearing page two of a 101-row CSV restores all eligible suggestions on page one", async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  await openApp(page, "/?tab=accounts");
  await expect(page.locator(".accounts-view")).toBeVisible();
  const csrf = (await page.context().cookies()).find(({name}) => name === "csrftoken")!.value;
  const headers = {"X-CSRFToken": csrf};
  const description = "Prueba de página";
  const rule = await page.request.post("/api/category-rules/", {headers, data: {
    account: 1, category: 4, description, kind: "expense", active: true, priority: 1,
    match_mode: "starts_with", amount_min: null, amount_max: null,
  }});
  expect(rule.ok()).toBe(true);
  const items = Array.from({length: 101}, (_, index) => "2026-01-03," + description + " " + index + ",-" + (100 + index) + ".25");
  const statement = ["date,description,amount,category,subcategory", ...items.map(line => line + ",,")].join("\n");
  const upload = await page.request.post("/api/imports/upload/", {headers, multipart: {account: "1", profile: "1",
    file: {name: "pages.csv", mimeType: "text/csv", buffer: Buffer.from(statement)}}});
  expect(upload.status()).toBe(201);
  const {id, pending_count} = (await upload.json()).batch;
  expect(pending_count).toBe(101);
  await openApp(page, "/?tab=review&focus=csv-review&batch=" + id);
  const accept = page.getByRole("button", {name: es["review.suggestion.accept"]});
  await expect(accept).toHaveCount(100);
  await page.getByRole("button", {name: es["review.csvNextPage"]}).click();
  await expect(accept).toHaveCount(1);
  const last = page.locator('[data-review-item^="csv:"]');
  const confirmation = page.waitForResponse(r => /\/api\/import-rows\/\d+\/confirm\/$/.test(r.url()));
  await last.getByRole("button", {name: es["common.import"], exact: true}).click();
  const confirmed = await confirmation;
  expect(confirmed.ok()).toBe(true);
  expect(confirmed.request().postDataJSON()).toEqual({category: "", new_category: "", new_subcategory: ""});
  await expect(accept).toHaveCount(100);
  await expect(page.getByRole("button", {name: es["review.csvNextPage"]})).toHaveCount(0);
});
