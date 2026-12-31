import {
  expect,
  test as base,
  type Browser,
  type BrowserContext,
  type BrowserContextOptions,
  type Locator,
  type Page,
  type TestInfo,
} from "playwright/test";
import {execFileSync} from "node:child_process";
import {nativeBinary, projectDir, workerDatabase} from "./backend-tools.mjs";

export {expect};

export function e2eWorkerSlot(testInfo: TestInfo): number {
  const projectWorkers = Number(process.env.E2E_PROJECT_WORKERS ?? 1);
  const webkitOffset = Number(process.env.E2E_WEBKIT_SLOT_OFFSET ?? projectWorkers);
  const slotCount = Number(process.env.E2E_SLOT_COUNT ?? Number.POSITIVE_INFINITY);
  const slot = (testInfo.project.name === "webkit" ? webkitOffset : 0) + testInfo.parallelIndex;
  if (testInfo.parallelIndex >= projectWorkers) {
    throw new Error(`Playwright asignó parallelIndex=${testInfo.parallelIndex}, pero solo se provisionaron ${projectWorkers} workers por proyecto.`);
  }
  if (!Number.isInteger(slot) || slot < 0 || slot >= slotCount) {
    throw new Error(`El worker E2E solicita el slot ${slot}; la ejecución solo provisionó ${slotCount} slot(s).`);
  }
  return slot;
}

export function e2eApiPort(testInfo: TestInfo): number {
  return Number(process.env.E2E_API_PORT_BASE ?? 18_000) + e2eWorkerSlot(testInfo);
}

export function e2eFrontendPort(testInfo: TestInfo): number {
  return Number(process.env.E2E_FRONTEND_PORT_BASE ?? 15_173) + e2eWorkerSlot(testInfo);
}

export function e2eApiOrigin(testInfo: TestInfo): string {
  return `http://127.0.0.1:${e2eApiPort(testInfo)}`;
}

export function e2eFrontendOrigin(testInfo: TestInfo): string {
  return `http://127.0.0.1:${e2eFrontendPort(testInfo)}`;
}

export const resetE2eDatabase = (testInfo: TestInfo) => {
  const databasePath = workerDatabase(e2eApiPort(testInfo));
  const seedPath = databasePath.replace(/\.sqlite3$/i, ".seed.sqlite3");
  try {
    execFileSync(nativeBinary("backend-rust"), ["reset_e2e_database", databasePath, seedPath], {
      cwd: projectDir,
      env: {...process.env, APP_BASE_DIR: projectDir, E2E_TEST_MODE: "1"},
      stdio: "pipe",
      timeout: 10_000,
    });
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ETIMEDOUT") {
      throw new Error(`El reset de la base E2E superó 10 s; posible lock activo: ${databasePath}`);
    }
    throw error;
  }
};

export const test = base.extend<{_workerIsolation: void}>({
  baseURL: async ({}, use, testInfo) => {
    await use(e2eFrontendOrigin(testInfo));
  },
  page: async ({page}, use, testInfo) => {
    await withPageErrorGuard(page, testInfo.title, use);
  },
  _workerIsolation: [
    async ({}, use, testInfo) => {
      resetE2eDatabase(testInfo);
      await use();
    },
    {auto: true},
  ],
});

// The auto fixture restores the worker database before each independent scenario.
// Keep sequences that intentionally share data together in runAppSteps.
export function appStep(timeoutMs: number, run: (page: Page, testInfo: TestInfo) => Promise<void>) {
  return async ({browser}: {browser: Browser}, testInfo: TestInfo) => {
    await runAppSteps(browser, testInfo, [{title: testInfo.title, timeoutMs}], (_, page) => run(page, testInfo));
  };
}

export interface AppStepConfig {
  title: string;
  timeoutMs?: number;
  contextOptions?: BrowserContextOptions;
}

export async function runAppSteps<Step extends AppStepConfig>(
  browser: Browser,
  testInfo: TestInfo,
  steps: readonly Step[],
  run: (step: Step, page: Page) => Promise<void>,
  {defaultTimeoutMs = 30_000}: {defaultTimeoutMs?: number} = {},
) {
  testInfo.setTimeout(steps.reduce((sum, step) => sum + (step.timeoutMs ?? defaultTimeoutMs) + 5_000, 0));
  const baseURL = e2eFrontendOrigin(testInfo);
  const failures: unknown[] = [];
  for (const step of steps) {
    let context: BrowserContext | undefined;
    try {
      await test.step(step.title, async () => {
        context = await browser.newContext({...step.contextOptions, baseURL});
        const page = await context.newPage();
        // Keep listening through teardown, after the last assertion has passed.
        page.once("crash", () => failures.push(new Error(`${step.title} · page crashed`)));
        await withPageErrorGuard(page, step.title, (page) => run(step, page));
      }, {timeout: step.timeoutMs ?? defaultTimeoutMs});
    } catch (error) {
      failures.push(error);
    } finally {
      try {
        await context?.close();
      } catch (cause) {
        failures.push(new Error(`${step.title} · browser context failed to close`, {cause}));
      }
    }
  }
  if (failures.length) throw new AggregateError(failures, `${failures.length} error(s) in browser scenarios`);
}

export function installPageErrorGuard(page: Page, title = test.info().title) {
  const errors: string[] = [];
  const record = (error: Error) => errors.push(error.message || String(error));
  page.on("pageerror", record);
  return (failed = false) => {
    page.off("pageerror", record);
    if (!errors.length) return;
    if (failed) {
      test.info().attachments.push({name: `${title} · pageerror`, contentType: "text/plain", body: Buffer.from(errors.join("\n"))});
      return;
    }
    expect(errors, `${title} · errores JavaScript en la página`).toEqual([]);
  };
}

async function withPageErrorGuard(page: Page, title: string, run: (page: Page) => Promise<void>) {
  const check = installPageErrorGuard(page, title);
  const errorsBefore = test.info().errors.length;
  let failed = true;
  try {
    await run(page);
    // Fixture teardown resumes after failures. Ignore soft assertions from earlier steps.
    failed = test.info().errors.length > errorsBefore;
  } finally {
    check(failed);
  }
}

export const openApp = async (page: Page, path = "/") => {
  await page.goto(path);
  await expect(page.locator(".app-frame")).toBeVisible();
  await expect(page.getByText("Cargando la aplicación…")).toHaveCount(0);
};

export async function expectStableVerticalPosition(element: Locator) {
  const page = element.page();
  const measure = async () => ({scroll: await page.evaluate(() => window.scrollY), y: (await element.boundingBox())?.y});
  await expect.poll(async () => {
    const before = await measure();
    await page.waitForTimeout(50);
    const after = await measure();
    if (before.y === undefined || after.y === undefined) return Number.POSITIVE_INFINITY;
    return Math.max(Math.abs(after.y - before.y), Math.abs(after.scroll - before.scroll));
  }, {timeout: 3000}).toBeLessThanOrEqual(0.5);
}

export async function apiContext(page: Page) {
  const origin = new URL(page.url()).origin;
  const csrf = (await page.context().cookies()).find((cookie) => cookie.name === "csrftoken")?.value;
  expect(csrf).toBeTruthy();
  return {origin, headers: {"X-CSRFToken": csrf!}};
}

export async function notifyOnline(page: Page) {
  await page.evaluate(() => window.dispatchEvent(new Event("online")));
}

export async function toggleAmounts(page: Page, hide: boolean) {
  const name = hide ? "Ocultar importes" : "Mostrar importes";
  const bar = page.locator(".bottom-nav");
  if (await bar.isVisible()) {
    await bar.getByRole("button", {name: "Más", exact: true}).press("Enter");
    const sheet = page.getByRole("dialog", {name: "Más secciones"});
    const toggle = sheet.getByRole("button", {name});
    await expect(toggle).toHaveAttribute("aria-pressed", String(!hide));
    await toggle.press("Enter");
    await expect(sheet).toBeHidden();
  } else {
    await page.keyboard.press("Control+k");
    const palette = page.getByRole("dialog", {name: "Buscar y ejecutar"});
    await palette.getByRole("searchbox").fill(name);
    await palette.getByRole("option", {name: new RegExp(name)}).press("Enter");
    await expect(palette).toBeHidden();
  }
}

export async function openCreation(page: Page, name: "Añadir movimiento" | "Añadir al plan") {
  const bar = page.locator(".bottom-nav");
  if (await bar.isVisible()) {
    await bar.getByRole("button", {name: "Más", exact: true}).click();
    const sheet = page.getByRole("dialog", {name: "Más secciones"});
    await sheet.getByRole("button", {name, exact: true}).click();
    await expect(sheet).toBeHidden();
  } else {
    await page.getByRole("button", {name, exact: true}).click();
  }
}

export const focusMotionPairwiseStates = <T extends {width: number}>(viewports: readonly T[]) => {
  const mobile = viewports.find(({width}) => width <= 480);
  const desktop = viewports.find(({width}) => width > 480);
  if (!mobile || !desktop) throw new Error("La matriz pairwise requiere un viewport móvil y otro de escritorio.");
  return [
    {viewport: mobile, input: "teclado", reducedMotion: false},
    {viewport: mobile, input: "puntero", reducedMotion: true},
    {viewport: desktop, input: "teclado", reducedMotion: true},
    {viewport: desktop, input: "puntero", reducedMotion: false},
  ] as const;
};

export const waitForAppRefresh = (page: Page) => Promise.all([
  page.waitForResponse((response) => response.url().includes("/api/bootstrap/") && response.ok()),
  page.waitForResponse((response) => response.url().includes("/api/options/") && response.ok()),
]);

export async function replaceControlledInput(input: Locator, value: string) {
  await input.evaluate((element, nextValue) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, nextValue);
    element.dispatchEvent(new Event("input", {bubbles: true}));
  }, value);
}

export function submitAgain(element: Element) {
  if (!(element instanceof HTMLFormElement)) throw new Error("Se esperaba un formulario");
  element.requestSubmit(element.querySelector<HTMLButtonElement>("button[type=submit]"));
}
