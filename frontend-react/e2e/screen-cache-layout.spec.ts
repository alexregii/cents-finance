import type {Browser, Page, TestInfo} from "playwright/test";
import {expect, openApp, runAppSteps, test} from "./helpers";

const scenarioTimeout = 30_000;

async function verifyInactiveScreenCache(page: Page, width: number) {
  await page.setViewportSize({width, height: 900});
  await openApp(page, "/");
  await expect(page.locator('[data-cached-tab="transactions"]')).toBeAttached();

  const navigation = width < 1024
    ? page.getByRole("navigation", {name: "Navegación principal"})
    : page.getByRole("navigation", {name: "Navegación principal de escritorio"});
  await navigation.getByRole("button", {name: "Movimientos", exact: true}).click();
  await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toBeVisible();
  const activeTransactions = page.locator('[data-cached-tab="transactions"]');
  const transactionControl = activeTransactions.locator("button").first();
  await transactionControl.focus();
  await expect(transactionControl).toBeFocused();

  const reviewNavigation = navigation.getByRole("button", {name: "Revisión", exact: true});
  await reviewNavigation.focus();
  await reviewNavigation.press("Enter");
  await expect(reviewNavigation).toBeFocused();

  const inactiveScreen = page.locator('[data-cached-tab="transactions"].database-screen-cache__inactive');
  await expect(inactiveScreen).toBeAttached();
  await expect(inactiveScreen).toHaveAttribute("aria-hidden", "true");
  expect(await inactiveScreen.evaluate((element) => (element as HTMLElement).inert)).toBe(true);
  await expect(page.getByRole("heading", {name: "Revisión", exact: true})).toBeVisible();
  await expect(page.getByRole("heading", {name: "Movimientos", exact: true})).toHaveCount(0);
  expect(await inactiveScreen.evaluate((element) => element.contains(document.activeElement))).toBe(false);
  for (let index = 0; index < 8; index += 1) {
    await page.keyboard.press("Tab");
    expect(await inactiveScreen.evaluate((element) => element.contains(document.activeElement))).toBe(false);
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
  });

  const scrollHeight = await page.evaluate(() => document.documentElement.scrollHeight);
  const inactiveBoxes = await inactiveScreen.evaluate((element) => {
    const oversizedContent = document.createElement("div");
    oversizedContent.style.height = "5000px";
    element.appendChild(oversizedContent);
    return oversizedContent.getClientRects().length;
  });
  expect(inactiveBoxes).toBe(0);

  await expect.poll(() => page.evaluate(() => document.documentElement.scrollHeight)).toBeLessThan(scrollHeight + 100);
}

async function runCacheSteps(
  browser: Browser,
  testInfo: TestInfo,
  steps: ReadonlyArray<{title: string; run: (page: Page) => Promise<void>}>,
) {
  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page), {defaultTimeoutMs: scenarioTimeout});
}

test("las pantallas cacheadas conservan foco, scroll y reducción de movimiento @webkit-only", async ({browser}, testInfo) => {
  await runCacheSteps(browser, testInfo, [
    {
      title: "las pantallas inactivas no reciben foco ni alargan el scroll a 390px",
      run: (page) => verifyInactiveScreenCache(page, 390),
    },
    {
      title: "la navegación reduce el movimiento espacial cuando el usuario lo solicita",
      run: async (page) => {
        await page.setViewportSize({width: 1280, height: 900});
        await page.emulateMedia({reducedMotion: "reduce"});
        await openApp(page, "/");

        const planningNavigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"}).getByRole("button", {name: "Plan", exact: true});
        await planningNavigation.focus();
        await planningNavigation.press("Enter");
        await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeVisible();
        const planningPage = page.locator('.motion-page[data-cached-tab="planning"]');
        await expect.poll(() => planningPage.evaluate((element) => ({opacity: getComputedStyle(element).opacity, transform: getComputedStyle(element).transform}))).toEqual({opacity: "1", transform: "none"});
      },
    },
  ]);
});

test("Plan desde Resumen abre el mes anunciado aunque Plan recuerde otro", async ({page}) => {
  await page.setViewportSize({width: 1240, height: 900});
  await openApp(page, "/?tab=planning&plan_month=2025-02");
  const month = page.getByLabel("Mes del plan", {exact: true});
  await expect(month).toHaveValue("2025-02");
  const {metrics} = await (await page.request.get("/api/bootstrap/")).json();
  const current = metrics.start.slice(0, 7);
  expect(current).not.toBe("2025-02");
  await page.getByRole("navigation", {name: "Navegación principal de escritorio"})
    .getByRole("button", {name: "Resumen", exact: true}).click();
  await page.getByRole("button", {name: /^Plan de /}).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("tab") === "planning" && url.searchParams.get("plan_month") === current);
  await expect(month).toHaveValue(current);
});

test("las pantallas cacheadas conservan foco, scroll y fundido de entrada @chromium-only", async ({browser}, testInfo) => {
  await runCacheSteps(browser, testInfo, [
    {
      title: "las pantallas inactivas no reciben foco ni alargan el scroll a 1280px",
      run: (page) => verifyInactiveScreenCache(page, 1280),
    },
    {
      title: "la navegación anima la sección si el usuario permite movimiento",
      run: async (page) => {
        await page.setViewportSize({width: 1280, height: 900});
        await page.emulateMedia({reducedMotion: "no-preference"});
        await openApp(page, "/");

        const dashboardPage = page.locator(".motion-page").filter({has: page.locator(".dashboard-cover")});
        await expect.poll(() => dashboardPage.evaluate((element) => getComputedStyle(element).transform === "none" && getComputedStyle(element).opacity === "1")).toBe(true);
        await page.evaluate(() => {
          const probe = window as Window & {sectionMotionObserved?: boolean};
          let frames = 0;
          const sample = () => {
            const pages = [...document.querySelectorAll<HTMLElement>(".motion-page:not(.database-screen-cache__inactive)")];
            if (pages.some((element) => getComputedStyle(element).opacity !== "1")) probe.sectionMotionObserved = true;
            if (!probe.sectionMotionObserved && frames++ < 45) requestAnimationFrame(sample);
          };
          requestAnimationFrame(sample);
        });
        const planningNavigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"}).getByRole("button", {name: "Plan", exact: true});
        await planningNavigation.focus();
        await planningNavigation.press("Enter");
        await expect(page.getByRole("heading", {name: "Plan", exact: true})).toBeVisible();
        await expect.poll(() => page.evaluate(() => (window as Window & {sectionMotionObserved?: boolean}).sectionMotionObserved)).toBe(true);
      },
    },
  ]);
});
