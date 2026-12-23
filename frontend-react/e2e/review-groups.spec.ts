import type {Page} from "playwright/test";
import {expect, installPageErrorGuard, openApp, appStep, test} from "./helpers";

type TestBankRow = Record<string, any>;
type TestBankPayload = {rows: TestBankRow[]; categories: TestBankRow[]; [key: string]: any};
type BulkRequest = {action: string; rows: number[]; categories?: Record<string, string>};
type BulkResponse = {status: number; body: Record<string, unknown>};

async function mockBankGroupApi(page: Page, makeRows: (payload: TestBankPayload) => TestBankRow[], respond: (request: BulkRequest) => BulkResponse = (request) => ({
  status: 200,
  body: {ok: true, message: `${request.rows.length} movimientos procesados.`, removed: request.rows, failed: []},
})) {
  let payload: TestBankPayload;
  let rows: TestBankRow[];
  let initialize: Promise<void> | null = null;
  const removedIds = new Set<number>();
  const bulkRequests: BulkRequest[] = [];
  await page.route("**/api/bank-review/", async (route) => {
    if (!initialize) initialize = route.fetch().then(async (response) => {
      payload = await response.json() as TestBankPayload;
      rows = makeRows(payload);
    });
    await initialize;
    await route.fulfill({
      status: 200,
      contentType: "application/json",
      body: JSON.stringify({...payload!, rows: rows!.filter((row) => !removedIds.has(row.id))}),
    });
  });
  await page.route("**/api/bank-review/bulk/", async (route) => {
    const request = route.request().postDataJSON() as BulkRequest;
    bulkRequests.push(request);
    const result = respond(request);
    for (const id of (result.body.removed as number[] | undefined) ?? []) removedIds.add(id);
    await route.fulfill({
      status: result.status,
      contentType: "application/json",
      body: JSON.stringify(result.body),
    });
  });
  return {bulkRequests, removedIds};
}

async function showGroups(page: Page) {
  await page.getByRole("button", {name: "Reglas", exact: true}).click();
  await page.getByRole("button", {name: "Grupos por regla"}).click();
}

function groupedRuleRows(payload: TestBankPayload, count: number, startId = 10000) {
  const template = payload.rows.find((row) => row.id === 2);
  expect(template).toBeTruthy();
  const category = template!.category ?? template!.suggested_category;
  const accountId = template!.bank_account.account.id as number;
  return Array.from({length: count}, (_, index) => ({
    ...template,
    id: startId + index,
    description: `Compra agrupada ${String(index + 1).padStart(2, "0")}`,
    category,
    suggested_category: category,
    category_rule_matches: [{id: 700, description: "Compra agrupada", kind: template!.kind, category, priority: 1, match_mode: "starts_with", account_id: accountId, amount_min: null, amount_max: null}],
    possible_duplicate: false,
    possible_transfer: false,
    fee_transaction_id: null,
    prediction: null,
    status: "pending",
  }));
}

test.describe("M14 agrupación de reglas en la cola y conflictos parciales @chromium-only", () => {
  const scenarioTimeout = 30_000;
  const steps: Array<{title: string; run: (page: Page) => Promise<void>}> = [
    {
      title: "la cola y el preview muestran las filas compatibles, incluidas las que necesitan la categoría de la regla",
      run: async (page) => {
        const assertNoPageErrors = installPageErrorGuard(page);
        const mock = await mockBankGroupApi(page, (payload) => groupedRuleRows(payload, 4, 14000).map((row, index) =>
          index < 2 ? row : {...row, category: null, suggested_category: null},
        ));

        await openApp(page, "/?tab=review&focus=bank-review");
        const bank = page.getByRole("region", {name: "Cola bancaria"});
        await expect(bank.locator('[data-review-item^="bank:"]')).toHaveCount(4);
        await showGroups(page);
        const detail = bank.getByRole("button", {name: /Ver detalle: Compra agrupada/});
        await detail.click();
        const preview = page.getByRole("dialog", {name: "Importar movimientos Compra agrupada"});
        await expect(preview.getByRole("checkbox")).toHaveCount(4);
        await expect(preview.getByText("Compra agrupada 03")).toBeVisible();
        await expect(preview.getByText("Compra agrupada 04")).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(preview).toHaveCount(0);
        await expect(detail).toBeFocused();
        await detail.press("Enter");
        await preview.getByRole("checkbox", {name: /Compra agrupada 02/}).uncheck();
        await preview.getByRole("checkbox", {name: /Compra agrupada 03/}).uncheck();
        await preview.getByRole("checkbox", {name: /Compra agrupada 04/}).uncheck();
        await expect(preview.getByText("3 quedan pendientes en Revisión")).toBeVisible();

        const response = page.waitForResponse((item) => item.url().includes("/api/bank-review/bulk/") && item.ok());
        await preview.getByRole("button", {name: "Importar 1 movimiento", exact: true}).click();
        await response;
        expect(mock.bulkRequests[0]?.rows).toEqual([14000]);
        await expect(preview).toHaveCount(0);
        await expect(bank.locator('[data-review-item="bank:14001"]')).toBeVisible();
        assertNoPageErrors();
      },
    },
    {
      title: "conflictos aplica solo filas compatibles y deja el resultado parcial en la cola",
      run: async (page) => {
        const assertNoPageErrors = installPageErrorGuard(page);
        const mock = await mockBankGroupApi(page, (payload) => {
          const template = payload.rows.find((row) => row.id === 2);
          expect(template).toBeTruthy();
          const food = template!.category ?? template!.suggested_category;
          const home = payload.categories.find((category) => category.display_name === "Vivienda E2E");
          expect(food).toBeTruthy();
          expect(home).toBeTruthy();
          const accountId = template!.bank_account.account.id as number;
          const ruleFood = {id: 700, description: "Compra agrupada", kind: template!.kind, category: food, priority: 1, match_mode: "starts_with", account_id: accountId, amount_min: null, amount_max: null};
          const ruleHome = {id: 701, description: "Compra", kind: template!.kind, category: home!, priority: 2, match_mode: "starts_with", account_id: accountId, amount_min: null, amount_max: null};
          return Array.from({length: 6}, (_, index) => ({
            ...template,
            id: 11000 + index,
            description: `Compra agrupada ${String(index + 1).padStart(2, "0")}`,
            category: food,
            suggested_category: food,
            category_rule_matches: index === 4 ? [ruleFood, ruleHome] : [ruleFood],
            review: {...template!.review, can_select: index !== 5, warnings: index === 5 ? ["possible-duplicate"] : []},
          possible_duplicate: index === 5,
            possible_transfer: false,
            fee_transaction_id: null,
            prediction: null,
            status: "pending",
          }));
        }, (request) => {
          const removed = request.rows.slice(0, 2);
          return {status: 200, body: {ok: true, message: "2 movimientos procesados. 1 requieren revisión individual.", removed, failed: request.rows.slice(2)}};
        });

        await openApp(page, "/?tab=review&focus=bank-review");
        const bank = page.getByRole("region", {name: "Cola bancaria"});
        const overridden = bank.locator('[data-review-item="bank:11003"]');
        await overridden.getByRole("button", {name: "Categoría: Comida E2E"}).click();
        await overridden.getByRole("option", {name: "Vivienda E2E"}).click();
        await expect(overridden.getByRole("button", {name: "Categoría: Vivienda E2E"})).toBeVisible();

        await showGroups(page);
        const conflicts = bank.getByRole("button", {name: "Revisar 3 filas por separado"});
        await conflicts.click();
        const individual = page.getByRole("dialog", {name: "Revisión individual"});
        await expect(individual.getByRole("listitem")).toHaveCount(3);
        await expect(individual.getByText(/La categoría del borrador difiere de la regla/)).toBeVisible();
        await expect(individual.getByText(/Varias reglas coinciden con categorías distintas/)).toBeVisible();
        await page.keyboard.press("Escape");
        await expect(conflicts).toBeFocused();
        await expect(individual).toHaveCount(0);

        await bank.getByRole("button", {name: /Ver detalle: Compra agrupada/}).click();
        const preview = page.getByRole("dialog", {name: "Importar movimientos Compra agrupada"});
        await expect(preview.getByRole("checkbox")).toHaveCount(3);
        await expect(preview.getByText("Compra agrupada 01")).toBeVisible();
        await expect(preview.getByText("Compra agrupada 02")).toBeVisible();
        await expect(preview.getByText("Compra agrupada 03")).toBeVisible();
        await expect(preview.getByText(/Compra agrupada 0[456]/)).toHaveCount(0);
        expect(mock.bulkRequests).toHaveLength(0);

        const confirm = preview.getByRole("button", {name: "Importar 3 movimientos", exact: true});
        const partialResponse = page.waitForResponse((response) => response.url().includes("/api/bank-review/bulk/") && response.ok());
        await confirm.focus();
        await confirm.press("Enter");
        await partialResponse;
        await expect.poll(() => mock.bulkRequests.length).toBe(1);
        await expect(page.getByText(/Se han procesado 2 movimientos\. Queda 1 movimiento por revisar\./)).toBeVisible();
        const bulkPayload = mock.bulkRequests[0];
        expect(bulkPayload?.rows).toEqual([11000, 11001, 11002]);
        expect(new Set(Object.values(bulkPayload?.categories ?? {}))).toEqual(new Set([String(bulkPayload?.categories?.["11000"])]));
        await expect(bank.getByRole("button", {name: /Ver detalle: Compra agrupada/})).toHaveCount(0);
        await expect(bank.locator('[data-review-item="bank:11002"]').getByRole("button", {name: "Categoría: Comida E2E"})).toBeVisible();
        await expect(bank.locator('[data-review-item="bank:11003"]').getByRole("button", {name: "Categoría: Vivienda E2E"})).toBeVisible();
        await expect(bank.locator('[data-review-item="bank:11004"]')).toBeVisible();
        await expect(bank.locator('[data-review-item="bank:11005"]')).toBeVisible();
        await expect(bank).toBeFocused();
        assertNoPageErrors();
      },
    },
  ];

  for (const step of steps) test(step.title, appStep(scenarioTimeout, step.run));
});
