import type {Page, TestInfo} from "playwright/test";
import type {DashboardOverview} from "../src/shared/model/dashboard";
import {expect, runAppSteps, test, type AppStepConfig} from "./helpers";

export const septemberSnapshot = {
  month: "2026-09",
  captured_at: "2026-09-24T00:00:00Z",
  payload: {metrics: {total_balance: 1234, income: 4567, expense: 3333}},
};

export function mockSnapshotRead(page: Page) {
  return page.route("**/api/dashboard/snapshot/**", (route) => route.fulfill({json: {snapshot: septemberSnapshot}}));
}

export type AppStep = AppStepConfig & {run: (page: Page, testInfo: TestInfo) => Promise<void>};

export function registerAppStepGroup(title: string, steps: readonly AppStep[]) {
  const midpoint = Math.ceil(steps.length / 2);
  const tag = title.match(/\s@(?:chromium|webkit)-only$/)?.[0] ?? "";
  const baseTitle = title.slice(0, title.length - tag.length);
  const chunks = steps.length >= 4 ? [steps.slice(0, midpoint), steps.slice(midpoint)] : [steps];
  for (const [index, chunk] of chunks.entries()) {
    const suffix = chunks.length > 1 ? ` (${index + 1}/2)` : "";
    test(`${baseTitle}${suffix}${tag}`, async ({browser}, testInfo) => {
      await runAppSteps(browser, testInfo, chunk, (step, page) => step.run(page, testInfo));
    });
  }
}

export function controlGeometry(page: Page, controlsSelector: string, legacySelector: string) {
  return page.locator("#main-content").evaluate((main, {controlsSelector, legacySelector}) => {
    const visible = (element: Element) => {
      const style = getComputedStyle(element);
      return style.display !== "none" && style.visibility !== "hidden" && element.getClientRects().length > 0;
    };
    const controls = [...main.querySelectorAll<HTMLElement>(controlsSelector)].filter(visible);
    return {
      heights: controls.map((control) => control.getBoundingClientRect().height),
      legacyControls: main.querySelectorAll(legacySelector).length,
      documentWidth: Math.max(document.documentElement.scrollWidth, document.body.scrollWidth),
      viewportWidth: document.documentElement.clientWidth,
    };
  }, {controlsSelector, legacySelector});
}

export async function expectDailyBalanceControl(page: Page, days: DashboardOverview["daily_balances"]) {
  const cover = page.locator(".dashboard-cover");
  if (days.length === 1) {
    const notice = cover.getByRole("status");
    await expect(notice).toHaveText("Mañana podrás comparar los dos primeros días del mes.");
    await expect(notice).toBeVisible();
    await expect(cover.getByRole("slider", {includeHidden: true})).toHaveCount(0);
    return;
  }
  const daily = cover.getByRole("slider", {name: "Saldo al cierre de cada día", exact: true});
  await expect(daily).toBeVisible();
  await expect(daily).toHaveAttribute("max", String(days.length - 1));
  await daily.focus();
  await daily.press("Home");
  const first = days[0];
  const amount = first.balance.toLocaleString("es-ES", {style: "currency", currency: "EUR"});
  await expect(daily).toHaveValue("0");
  const date = new Date(`${first.date}T00:00:00`).toLocaleDateString("es-ES", {day: "numeric", month: "short"});
  await expect(cover.getByRole("img")).toHaveAccessibleName(`Saldo del ${date}: ${amount}`);
  await daily.press("ArrowRight");
  await expect(daily).toHaveValue("1");
  await daily.press("End");
  await expect(daily).toHaveValue(String(days.length - 1));
  const box = (await daily.boundingBox())!;
  await page.mouse.move(box.x + box.width - 1, box.y + 3);
  await page.mouse.down();
  await page.mouse.move(box.x + 1, box.y + 4, {steps: 6});
  await page.mouse.up();
  await expect(daily).toHaveValue("0");
  await expect(daily).toBeFocused();
  await page.mouse.click(box.x + box.width - 1, box.y + box.height / 2);
  await expect(daily).toHaveValue(String(days.length - 1));
  await daily.press("Tab");
  await expect(cover.getByRole("heading", {name: "Saldo total", exact: true})).toBeVisible();
}
