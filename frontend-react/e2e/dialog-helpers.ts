import type {Locator, Page} from "playwright/test";
import {expect} from "./helpers";

export async function expectDialogDismissal(page: Page, opener: Locator, dialog: Locator) {
  await opener.scrollIntoViewIfNeeded();
  await opener.focus();
  const keyboardScroll = await page.evaluate(() => window.scrollY);
  await opener.press("Enter");
  await expect(dialog).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(keyboardScroll);

  await opener.click();
  await expect(dialog).toBeVisible();
  const pointerScroll = await page.evaluate(() => window.scrollY);
  await dialog.getByRole("button", {name: "Cancelar"}).click();
  await expect(dialog).toHaveCount(0);
  await expect(opener).toBeFocused();
  expect(await page.evaluate(() => window.scrollY)).toBe(pointerScroll);
}

export async function expectBusyButtonFocused(button: Locator) {
  await expect(button).toHaveAttribute("aria-disabled", "true");
  await expect(button).toHaveAttribute("aria-busy", "true");
  expect(await button.evaluate((element) => (element as HTMLButtonElement).disabled)).toBe(false);
  await expect(button).toBeFocused();
}
