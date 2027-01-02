import {expect, openApp, test} from "./helpers";

test("Avisos y detalles en PC vuelve desde el presupuesto exacto y desde el saldo de una cuenta", async ({page}) => {
  await page.setViewportSize({width: 1280, height: 760});
  await page.route("**/api/bootstrap/", async route => {
    const response = await route.fetch();
    const data = await response.json();
    const category = data.categories.find((item: {kind: string}) => item.kind === "expense");
    data.dashboard.budget_risk = {
      id: 912, category, limit: 100, spent: 125, remaining: -25,
      percent: 125, actual_percent: 125, projected_percent: 140, pace: "high",
    };
    data.dashboard.refunds = [{description: "Tienda", amount: 25, url: "/?tab=transactions"}];
    await route.fulfill({response, json: data});
  });
  await page.route(/\/api\/planning\/\?month=/, async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.budget_progress = [910, 912].map(id => ({
      id, category: data.categories[id === 910 ? 0 : 1], limit: 100, spent: 125, remaining: -25,
      percent: 125, actual_percent: 125, projected_percent: 140, pace: "high",
    }));
    await route.fulfill({response, json: data});
  });
  await openApp(page);
  const trigger = page.locator(".dashboard-more-trigger");
  await trigger.press("Enter");
  const more = page.locator(".dashboard-more-content");
  const budget = more.getByRole("link", {name: "Revisar presupuesto"});
  await expect(budget).toHaveAttribute("href", /plan_month=\d{4}-\d{2}#planning-budget-912$/);
  await budget.click();
  await expect(page.locator("#planning-budget-912")).toBeFocused();
  await page.goBack();
  await expect(budget).toBeFocused();
  await expect(budget).toBeInViewport();
  await page.keyboard.press("Tab");
  await expect(more.locator('[data-history-focus="dashboard-alert-pending-refunds"]')).toBeFocused();
  const close = more.locator(".snapshot-widget");
  await expect(close.getByRole("heading")).toHaveText(/Cierre mensual · .+\d{4}/);
  await expect(close).toContainText("sin modificar los saldos");
  expect((await close.boundingBox())!.y).toBeLessThan((await more.locator(".dashboard-recent").boundingBox())!.y);
  const account = more.locator(".account-balance-list a").first();
  await account.press("Enter");
  await expect(page.locator(".account-detail-header")).toBeVisible();
  await page.goBack();
  await expect(account).toBeFocused();
  await expect(account).toBeInViewport();
  await trigger.press("Enter");
  await expect(more).toBeHidden();
  await expect(trigger).toBeFocused();
});
