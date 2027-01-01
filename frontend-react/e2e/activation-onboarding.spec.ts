import type {Page, TestInfo} from "playwright/test";
import {expect, openApp, runAppSteps, test} from "./helpers";
import type {BootstrapPayload, DashboardActivation} from "../src/shared/model/bootstrap";

async function showActivationState(page: Page, activation: DashboardActivation, {emptyLedger = false} = {}) {
  await page.route("**/api/bootstrap/", async (route) => {
    const response = await route.fetch();
    expect(response.ok()).toBe(true);
    const source = await response.json() as BootstrapPayload;
    const payload: BootstrapPayload = emptyLedger ? {
      ...source,
      activation,
      accounts: [],
      recent: [],
      review_queue: [],
      dashboard: {...source.dashboard, account_balances: [], priority_tasks: [], bank_errors: []},
      metrics: {...source.metrics, total_balance: 0, income: 0, expense: 0, net_savings: 0},
      review: {...source.review, has_pending_review: false, total_pending_count: 0},
    } : {...source, activation};
    await route.fulfill({response, json: payload});
  });
}

const empty: DashboardActivation = {
  has_active_account: false,
  has_reviewed_movement: false,
  pending_review_count: 0,
  has_savings_objective: false,
  distinct_activity_months: 0,
  is_mature: false,
  time_to_first_reviewed_movement_seconds: null,
};

test("instalación vacía ofrece una cuenta accesible por teclado", async ({page}, testInfo) => {
  await page.setViewportSize({width: 390, height: 844});
  await showActivationState(page, empty, {emptyLedger: true});
  await openApp(page, "/");

  const guide = page.locator(".dashboard-activation");
  await expect(guide.getByRole("heading", {name: "Primeros pasos"})).toBeVisible();
  const progress = guide.getByRole("paragraph").filter({hasText: "de 3 pasos completados"});
  await expect(progress).toBeVisible();
  await expect(progress).toMatchAriaSnapshot("- paragraph: 0 de 3 pasos completados");
  const geometry = await page.evaluate(() => ({width: document.documentElement.scrollWidth, viewport: document.documentElement.clientWidth}));
  expect(geometry.width).toBeLessThanOrEqual(geometry.viewport);
  await expect(guide.getByRole("button", {name: "Añadir o activar una cuenta"})).toHaveCSS("min-height", "44px");
  await guide.screenshot({path: testInfo.outputPath("activation-mobile.png")});
  await page.screenshot({path: testInfo.outputPath("activation-mobile-page.png")});
  const addAccount = guide.getByRole("button", {name: "Añadir o activar una cuenta"});
  await addAccount.focus();
  await expect(addAccount).toBeFocused();
  await page.keyboard.press("Enter");

  await expect(page).toHaveURL(/tab=accounts/);
  await expect(page.getByRole("button", {name: /Añadir cuenta/})).toBeVisible();
});

test("Primeros pasos mantiene las dos acciones dentro del panel al ampliar el texto", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await showActivationState(page, {...empty, has_active_account: true});
  await openApp(page);
  await page.evaluate(() => {document.documentElement.style.fontSize = "200%";});
  const guide = page.locator(".dashboard-activation");
  const add = guide.getByRole("button", {name: "Añadir mi primer movimiento"});
  const hide = guide.getByRole("button", {name: "Ocultar guía"});
  await add.focus();
  for (const action of [add, hide]) {
    if (action === hide) await page.keyboard.press("Tab");
    await expect(action).toBeFocused();
    await action.evaluate(button => button.scrollIntoView({block: "center", behavior: "instant"}));
    await expect.poll(() => action.evaluate(button => {
      const panel = button.closest(".dashboard-activation")!.getBoundingClientRect();
      const {left, right, top, height} = button.getBoundingClientRect();
      return left >= panel.left && right <= panel.right && button.scrollWidth <= button.clientWidth
        && [left + 7, right - 7].every(x => button.contains(document.elementFromPoint(x, top + height / 2)));
    })).toBe(true);
  }
});

test("los recorridos de activación y preferencia Dashboard conservan foco y navegación @chromium-only", async ({browser}, testInfo) => {
  const steps: ReadonlyArray<{title: string; run: (page: Page, info: TestInfo) => Promise<void>}> = [
    {
      title: "el primer movimiento abre el formulario manual desde el resumen",
      run: async (page, info) => {
        await showActivationState(page, {...empty, has_active_account: true});
        await openApp(page, "/");
        const guide = page.locator(".dashboard-activation");
        await guide.screenshot({path: info.outputPath("activation-desktop.png")});
        await guide.getByRole("button", {name: "Añadir mi primer movimiento"}).click();

        await expect(page).toHaveURL(/tab=transactions/);
        await expect(page.getByRole("dialog", {name: "Movimiento manual"})).toBeVisible();
        await expect(page.getByRole("button", {name: "Guardar movimiento"})).toBeVisible();
      },
    },
    {
      title: "movimientos pendientes llevan a Review sin marcar el primer movimiento como revisado",
      run: async (page) => {
        await showActivationState(page, {...empty, has_active_account: true, pending_review_count: 2});
        await openApp(page, "/");

        const guide = page.locator(".dashboard-activation");
        const movement = guide.getByRole("listitem").filter({hasText: "movimientos pendientes de revisar"});
        await expect(movement).toBeVisible();
        await expect(movement).toMatchAriaSnapshot([
          "- listitem:",
          "  - strong: Movimiento",
          "  - text: 2 movimientos pendientes de revisar",
        ].join("\n"));
        await guide.getByRole("button", {name: "Revisar movimientos"}).click();
        await expect(page).toHaveURL(/tab=review/);
      },
    },
    {
      title: "la primera meta abre su formulario, y las instalaciones maduras no reciben guía",
      run: async (page) => {
        const withMovement = {...empty, has_active_account: true, has_reviewed_movement: true, distinct_activity_months: 1, time_to_first_reviewed_movement_seconds: 12};
        await showActivationState(page, withMovement);
        await openApp(page, "/");
        const guide = page.locator(".dashboard-activation");
        const create = guide.getByRole("button", {name: "Crear una meta de ahorro", exact: true});
        await expect(create).toBeVisible();
        await create.click();

        await expect(page).toHaveURL(/tab=planning#planning-objective-create$/);
        const editor = page.getByRole("dialog", {name: "Añadir meta"});
        await expect(editor).toBeVisible();
        await expect(editor.getByLabel("Nombre de la meta")).toBeFocused();

        await editor.getByRole("button", {name: "Cerrar creación de meta"}).click();
        await expect(editor).toBeHidden();
        await page.goBack();
        await expect(create).toBeFocused();
        await expect(create).toBeInViewport();
        await page.keyboard.press("Tab");
        await expect(guide.getByRole("button", {name: "Ocultar guía"})).toBeFocused();
        await create.press("Enter");
        await expect(page).toHaveURL(/tab=planning#planning-objective-create$/);
        await expect(editor).toBeVisible();
        await expect(editor.getByLabel("Nombre de la meta")).toBeFocused();

        await showActivationState(page, {...withMovement, is_mature: true, distinct_activity_months: 3});
        await page.goto("/");
        await expect(page.getByRole("button", {name: "Personalizar"})).toBeVisible();
        await expect(page.getByRole("heading", {name: "Primeros pasos"})).toHaveCount(0);
        await expect(page.getByRole("dialog")).toHaveCount(0);
      },
    },
    {
      title: "sin conexión el estado de error no inventa pasos ni bloquea la recuperación",
      run: async (page) => {
        await page.addInitScript(() => Object.defineProperty(navigator, "onLine", {configurable: true, value: false}));
        await page.route("**/api/bootstrap/", (route) => route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({error: "Bootstrap temporalmente no disponible."}),
        }));
        await page.goto("/");

        const offline = page.getByRole("heading", {name: "Sin conexión y sin datos recientes"});
        await expect(offline).toBeVisible();
        const retry = page.getByRole("button", {name: "Reintentar"});
        await expect(retry).toBeVisible();
        const guide = page.getByRole("heading", {name: "Primeros pasos"});
        await expect(guide).toHaveCount(0);
        await showActivationState(page, {...empty, has_active_account: true});
        const recovered = page.waitForResponse((response) => response.url().endsWith("/api/bootstrap/") && response.ok());
        await retry.click();
        await recovered;
        await expect(guide).toBeVisible();
        await expect(offline).toHaveCount(0);
        await expect(page.getByText("Bootstrap temporalmente no disponible.")).toHaveCount(0);
      },
    },
    {
      title: "ocultar la guía usa la preferencia Dashboard persistente",
      run: async (page) => {
        await showActivationState(page, {...empty, has_active_account: true});
        await openApp(page, "/");
        const savedPreferences = page.waitForResponse((response) =>
          response.url().includes("/api/dashboard/preferences/") && response.request().method() === "PUT" && response.ok(),
        );
        const hideGuide = page.locator(".dashboard-activation").getByRole("button", {name: "Ocultar guía"});
        await hideGuide.focus();
        await page.keyboard.press("Enter");
        await savedPreferences;
        await expect(page.getByRole("button", {name: "Personalizar"})).toBeFocused();
        await expect(page.getByRole("heading", {name: "Primeros pasos"})).toHaveCount(0);
        const saved = await page.request.get("/api/dashboard/preferences/");
        expect((await saved.json()).preferences.hidden_widgets).toContain("activation");
        const refreshedBootstrap = page.waitForResponse((response) => response.url().includes("/api/bootstrap/") && response.ok());
        await page.reload();
        await refreshedBootstrap;
        await expect(page.getByRole("button", {name: "Personalizar"})).toBeVisible();
        await expect(page.getByRole("heading", {name: "Primeros pasos"})).toHaveCount(0);
      },
    },
  ];

  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page, testInfo));
});
