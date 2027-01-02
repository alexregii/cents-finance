import {expect, openApp, test} from "./helpers";

test("descarga una copia sin salir de Ajustes y explica la clave por separado", async ({page}) => {
  // The E2E seed has no storage key. The image smoke test checks the actual ciphertext.
  await page.route("**/api/recovery/", async route => {
    const response = await route.fetch();
    await route.fulfill({response, json: {...await response.json(), can_download: true}});
  });
  await page.route("**/api/recovery/download/", async route => {
    expect(route.request().method()).toBe("POST");
    await route.fulfill({contentType: "application/zip", body: Buffer.from("PK synthetic")});
  });

  await page.setViewportSize({width: 360, height: 800});
  await openApp(page, "/?tab=settings");
  await page.getByRole("button", {name: /^Datos y copias/}).click();
  const help = page.getByRole("button", {name: "Cómo recuperar tus datos"});
  await help.click();
  const sheet = page.getByRole("dialog", {name: "Cómo recuperar tus datos"});
  await expect(sheet).toContainText("storage.key");
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  const ready = page.waitForEvent("download");
  await page.getByRole("button", {name: "Descargar copia cifrada"}).click();
  const file = await ready;
  expect(file.suggestedFilename()).toMatch(/^cents-.*\.zip$/);
  expect(await file.failure()).toBeNull();
  await expect(page.getByRole("button", {name: "Guardar en el servidor"})).toBeEnabled();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});
