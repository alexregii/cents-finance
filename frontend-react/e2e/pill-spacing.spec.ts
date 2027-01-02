import type {Locator} from "playwright/test";
import {expect, openApp, test} from "./helpers";

async function checkEnd(control: Locator, side: "start" | "end", baseRem: number) {
  await expect(control).toBeVisible();
  const geometry = await control.evaluate(async (element, side) => {
    await document.fonts.ready;
    const rect = element.getBoundingClientRect();
    const icon = element.querySelector(":scope > svg")!.getBoundingClientRect();
    const style = getComputedStyle(element);
    return {
      radius: rect.height / 2,
      center: (side === "start" ? icon.left - rect.left : rect.right - icon.right) + icon.width / 2,
      y: icon.top + icon.height / 2 - rect.top,
      padding: parseFloat(side === "start" ? style.paddingInlineEnd : style.paddingInlineStart),
      rem: parseFloat(getComputedStyle(document.documentElement).fontSize),
    };
  }, side);
  expect(Math.abs(geometry.center - geometry.radius)).toBeLessThan(0.6);
  expect(Math.abs(geometry.y - geometry.radius)).toBeLessThan(0.6);
  expect(Math.abs(geometry.padding - (baseRem * geometry.rem + .21 * geometry.radius))).toBeLessThan(0.6);
}

test("pill icons stay concentric across sizes, borders and filter labels", async ({page}) => {
  for (const width of [360, 1280]) {
    await page.setViewportSize({width, height: 844});
    await openApp(page, "/?tab=review");
    await checkEnd(page.locator(".review-category-choice").first(), "end", .875);
    const confirm = page.locator(".review-confirm").first();
    await checkEnd(confirm, "start", .875);
    await confirm.evaluate(element => {
      element.style.setProperty("--pill-height", "52px");
      element.style.setProperty("--pill-icon-size", "20px");
    });
    await checkEnd(confirm, "start", .875);

    await openApp(page, "/?tab=transactions&kind=expense&month=2026-07");
    await checkEnd(page.locator(".ui-ledger-filter-strip__chip").first(), "end", .875);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(1);

    await openApp(page, "/?tab=settings&settings_section=classification");
    if (width === 360) await checkEnd(page.locator(".settings-back"), "start", 0);
    const tag = page.locator(".catalog-kind-tag").first();
    await expect(tag).toBeVisible();
    const insets = await tag.evaluate(element => {
      const style = getComputedStyle(element);
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const expected = .42 * rem + .21 * element.getBoundingClientRect().height / 2;
      return [style.paddingInlineStart, style.paddingInlineEnd].map(padding => Math.abs(parseFloat(padding) - expected));
    });
    expect(Math.max(...insets)).toBeLessThan(.6);
  }
});
