import type {Page, TestInfo} from "playwright/test";
import {expect, openApp, runAppSteps, test} from "./helpers";

const visiblePrimaryLabels = ["Resumen", "Movimientos", "Revisión", "Estadísticas"] as const;

test("el indicador móvil se desliza bajo las etiquetas sin seguir el scroll de cada pestaña", async ({page}) => {
  await page.setViewportSize({width: 390, height: 680});
  await openApp(page, "/?tab=transactions&q=E2E");
  await expect(page.locator("[data-ledger-item-id]").nth(4)).toBeVisible();
  await page.evaluate(() => window.scrollTo(0, 180));
  const saved = await page.evaluate(() => window.scrollY);
  expect(saved).toBeGreaterThan(0);
  const nav = page.locator(".bottom-nav");
  await nav.getByRole("button", {name: "Resumen"}).click();
  await expect(page.locator(".dashboard-shell")).toBeVisible();
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(0);

  // Include the decorative indicator in hit testing to check its paint order.
  await page.addStyleTag({content: ".bottom-nav .nav-indicator { pointer-events: auto }"});
  const frames = await nav.evaluate(async bar => {
    const indicator = () => bar.querySelector(".nav-indicator")!;
    const start = indicator().getBoundingClientRect();
    const label = bar.querySelector(".nav-label")!;
    const target = bar.querySelectorAll("button")[1];
    const samples = [];
    target.click();
    for (let i = 0; i < 24; i++) {
      await new Promise(requestAnimationFrame);
      const rect = indicator().getBoundingClientRect();
      const {x, y, width, height} = label.getBoundingClientRect();
      const layers = document.elementsFromPoint(x + width / 2, y + height / 2);
      samples.push({
        drift: Math.abs(rect.top - start.top),
        covered: layers.includes(indicator()) && layers.indexOf(indicator()) < layers.indexOf(label),
      });
    }
    return samples;
  });
  expect(Math.max(...frames.map(frame => frame.drift))).toBeLessThan(1);
  expect(frames.some(frame => frame.covered)).toBe(false);
  await expect.poll(() => page.evaluate(() => scrollY)).toBe(saved);
  await expect(nav.getByRole("button", {name: "Movimientos"}).locator(".nav-indicator")).toBeVisible();
});

for (const reduced of [false, true]) {
  test(`detalle e indicador móvil respetan el movimiento reducido (${reduced}) @chromium-only`, async ({page}) => {
    await page.setViewportSize({width: 360, height: 844});
    await page.emulateMedia({reducedMotion: reduced ? "reduce" : "no-preference"});
    await openApp(page, "/?tab=review");
    const card = page.locator('[data-review-item="bank:2"]');
    await expect(card).toBeVisible();
    await page.evaluate(() => document.fonts.ready);
    const {opening, closing, horizontal, headerHeights} = await card.evaluate(async (row) => {
      const header = row.querySelector<HTMLButtonElement>(".review-identity")!;
      const nav = document.querySelector(".bottom-nav")!;
      const headerHeights = new Set<number>();
      const height = () => {
        headerHeights.add(header.offsetHeight);
        return row.getBoundingClientRect().height;
      };
      // Sample in the page so intermediate frames aren't lost between Playwright calls.
      async function sample(button: HTMLButtonElement, measure: () => number) {
        const values = [measure()];
        button.click();
        for (let i = 0; i < 24; i++) {
          await new Promise(requestAnimationFrame);
          values.push(measure());
        }
        return values;
      }
      const opening = await sample(header, height);
      const closing = await sample(header, height);
      const horizontal = await sample(nav.querySelectorAll("button")[1],
        () => nav.querySelector(".nav-indicator")!.getBoundingClientRect().left);
      return {opening, closing, horizontal, headerHeights: headerHeights.size};
    });
    expect(headerHeights).toBe(1);
    expect(opening.at(-1)).toBeGreaterThan(opening[0]);
    expect(closing.at(-1)).toBe(opening[0]);
    expect(horizontal.at(-1)).toBeLessThan(horizontal[0]);
    for (const values of [opening, closing, horizontal]) {
      const low = Math.min(values[0], values.at(-1)!);
      const high = Math.max(values[0], values.at(-1)!);
      expect(values.some(value => value > low + 1 && value < high - 1)).toBe(!reduced);
    }
    await expect(page.locator('.bottom-nav [aria-current="page"] .nav-indicator')).toHaveCount(1);
  });
}

test("la navegación móvil compartida conserva labels, temas y movimiento reducido", async ({browser}, testInfo) => {
  const steps: Array<{title: string; run: (page: Page, info: TestInfo) => Promise<void>}> = [
    {
      title: "la navegación móvil conserva labels legibles, nombres completos y targets táctiles",
      run: async (page, info) => {
        const nav = page.locator(".bottom-nav");

        for (const width of [320, 390, 448, 449]) {
          await page.setViewportSize({width, height: 844});
          await openApp(page);
          await expect(nav).toBeVisible();
          await expect(nav.getByRole("button")).toHaveCount(5);
          await expect(nav.locator(".nav-label")).toHaveText([...visiblePrimaryLabels, "Más"]);
          await expect(nav.getByRole("button", {name: "Más", exact: true})).toBeVisible();
          await expect(nav.locator(".nav-indicator")).toHaveCount(1);
          await expect(nav).toHaveCSS("height", "56px");
          await page.screenshot({path: info.outputPath(`mobile-navigation-${width}.png`), animations: "disabled"});

          const documentWidth = await page.evaluate(() => Math.max(document.documentElement.scrollWidth, document.body.scrollWidth));
          expect(documentWidth, `la vista de ${width}px no debe desbordarse`).toBeLessThanOrEqual(width);

          for (const label of visiblePrimaryLabels) {
            const button = nav.getByRole("button", {name: label, exact: true});
            await expect(button).toBeVisible();
            const metrics = await button.evaluate((element) => {
              const button = element.getBoundingClientRect();
              const label = element.querySelector(".nav-label")!;
              const labelRect = label.getBoundingClientRect();
              const style = getComputedStyle(label);
              return {
                buttonWidth: button.width,
                buttonHeight: button.height,
                labelScrollWidth: label.scrollWidth,
                labelClientWidth: label.clientWidth,
                labelLeft: labelRect.left,
                labelRight: labelRect.right,
                buttonLeft: button.left,
                buttonRight: button.right,
                textOverflow: style.textOverflow,
              };
            });
            expect.soft(metrics.buttonWidth, `${label} a ${width}px`).toBeGreaterThanOrEqual(44);
            expect.soft(metrics.buttonHeight, `${label} a ${width}px`).toBeGreaterThanOrEqual(44);
            expect.soft(metrics.labelScrollWidth, `${label} no debe truncarse a ${width}px`).toBeLessThanOrEqual(metrics.labelClientWidth);
            expect.soft(metrics.textOverflow, `${label} no debe depender de elipsis`).toBe("clip");
            expect.soft(metrics.labelLeft).toBeGreaterThanOrEqual(metrics.buttonLeft);
            expect.soft(metrics.labelRight).toBeLessThanOrEqual(metrics.buttonRight);
            expect.soft(await button.getAttribute("aria-label"), `${label} debe publicar su nombre accesible completo`).toBe(label);
          }

          for (const button of await nav.getByRole("button").all()) {
            const box = await button.boundingBox();
            expect.soft(box?.width).toBeGreaterThanOrEqual(44);
            expect.soft(box?.height).toBeGreaterThanOrEqual(44);
          }
        }

        await page.setViewportSize({width: 1280, height: 900});
        await openApp(page);
        await page.screenshot({path: info.outputPath("desktop-1280.png"), animations: "disabled"});

      },
    },
    {
      title: "la navegación respeta Mineral, Basalt y movimiento reducido",
      run: async (page, info) => {
        await page.setViewportSize({width: 390, height: 844});

        for (const theme of ["mineral", "basalt"] as const) {
          await openApp(page);
          await page.evaluate((selectedTheme) => {
            localStorage.setItem("app.preferences.v1", JSON.stringify({version: 1, theme: selectedTheme, privacyMode: false}));
          }, theme);

          for (const reducedMotion of [false, true]) {
            await page.emulateMedia({reducedMotion: reducedMotion ? "reduce" : "no-preference"});
            await page.reload();
            await expect(page.locator(`.app-frame[data-theme="${theme}"]`)).toBeVisible();
            await expect(page.getByText("Cargando la aplicación…")).toHaveCount(0);
            expect(await page.evaluate(() => window.matchMedia("(prefers-reduced-motion: reduce)").matches)).toBe(reducedMotion);

            const nav = page.locator(".bottom-nav");
            const more = nav.getByRole("button", {name: "Más", exact: true});
            const motion = await page.evaluateHandle(() => ({
              positions: new Promise<number[]>((resolve) => {
                const observer = new MutationObserver(() => {
                  const sheet = document.getElementById("more-sheet");
                  if (!sheet) return;
                  observer.disconnect();
                  const tops: number[] = [];
                  const sample = () => {
                    tops.push(sheet.getBoundingClientRect().top);
                    if (tops.length < 24) requestAnimationFrame(sample);
                    else resolve(tops);
                  };
                  sample();
                });
                observer.observe(document.body, {childList: true, subtree: true});
              }),
            }));
            await more.click();
            const sheet = page.getByRole("dialog", {name: "Más secciones", exact: true});
            await expect(sheet).toBeVisible();
            const tops = await motion.evaluate(({positions}) => positions);
            expect(tops.length).toBeGreaterThan(20);
            if (reducedMotion) expect(Math.max(...tops) - Math.min(...tops)).toBeLessThan(1);
            else {
              const end = tops[tops.length - 1];
              expect(tops[0] - end).toBeGreaterThan(20);
              expect(tops.some((top) => top < tops[0] - 1 && top > end + 1)).toBe(true);
            }
            await page.screenshot({path: info.outputPath(`mobile-navigation-${theme}-${reducedMotion ? "reduced" : "normal"}.png`), animations: "disabled"});
            await page.keyboard.press("Escape");
            await expect(sheet).toBeHidden();
            await expect(more).toBeFocused();
          }
        }

      },
    },
  ];

  await runAppSteps(browser, testInfo, steps, (step, page) => step.run(page, testInfo));
});

test("al ampliar la letra, la cabecera conserva el título y cada acción tiene su propio espacio", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page);
  const bell = page.locator("#dashboard-alert-summary");
  await expect(bell).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const title = page.locator("#app-section-title");
  const fits = () => title.evaluate(el => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth);
  await expect.poll(fits).toBe(true);
  const brand = page.locator(".brand-button");
  expect(await brand.evaluate(el => {
    const rect = el.getBoundingClientRect();
    return el.contains(document.elementFromPoint(rect.right - 1, rect.y + rect.height / 2));
  })).toBe(true);
  await brand.focus();
  await page.keyboard.press("Tab");
  await expect(bell).toBeFocused();
  await page.locator(".bottom-nav").getByRole("button", {name: "Estadísticas"}).click();
  const period = page.locator(".stats-period-shortcut");
  await expect(period).toBeVisible();
  await expect.poll(fits).toBe(true);
  await period.press("Enter");
  await expect(page.getByRole("dialog", {name: "Cambiar periodo y base"})).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(period).toBeFocused();
});

test("al ampliar la letra, las cinco etiquetas y el contador caben sin tapar el final de la vista", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.route("**/api/bootstrap/", async route => {
    const response = await route.fetch();
    const bootstrap = await response.json();
    bootstrap.review.total_pending_count = 117;
    await route.fulfill({response, json: bootstrap});
  });
  await openApp(page, "/?tab=transactions");
  const nav = page.locator(".bottom-nav");
  const buttons = nav.getByRole("button");
  const review = buttons.nth(2);
  await expect(review).toHaveAccessibleDescription("117 operaciones pendientes");
  await expect(review.locator(".nav-count")).toHaveText("99+");
  await page.evaluate(() => document.fonts.ready);
  for (const [width, height, size] of [[320, 640, 16], [320, 640, 20], [390, 844, 24], [320, 640, 32], [512, 384, 32], [390, 844, 16]]) {
    await page.setViewportSize({width, height});
    await page.evaluate(size => {document.documentElement.style.fontSize = size + "px";}, size);
    await expect.poll(() => nav.evaluate(bar => {
      const bounds = bar.getBoundingClientRect();
      const available = parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom);
      const layout = Array.from(bar.querySelectorAll("button"), button => {
        const rect = button.getBoundingClientRect();
        const label = button.querySelector(".nav-label")!.getBoundingClientRect();
        const count = button.querySelector(".nav-count")?.getBoundingClientRect();
        const center = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
        const fits = Array.from(button.querySelectorAll(".nav-label, .nav-count, svg")).every(element => {
          const box = element.getBoundingClientRect();
          return box.width > 0 && box.left >= rect.left - .5 && box.right <= rect.right + .5;
        });
        return button.contains(center) && rect.width >= 44 && rect.height >= 44 && fits && (!count || count.bottom <= label.top + .5);
      });
      return layout.every(Boolean) && available >= bounds.height && bar.scrollWidth <= bar.clientWidth;
    }), `${width} × ${height} con raíz de ${size} px`).toBe(true);
    if (size === 16) await expect(nav).toHaveCSS("height", "56px");
    if (size === 32) expect((await nav.boundingBox())!.height).toBeLessThanOrEqual(113);
  }
  const reserved = await page.evaluate(() => {
    // A keyboard return can happen in the same frame, before the next resize notification.
    document.documentElement.style.fontSize = "32px";
    return parseFloat(getComputedStyle(document.documentElement).scrollPaddingBottom);
  });
  expect(reserved).toBeGreaterThanOrEqual((await nav.boundingBox())!.height);
  await buttons.first().focus();
  for (const button of (await buttons.all()).slice(1)) {
    await page.keyboard.press("Tab");
    await expect(button).toBeFocused();
    await expect(button).toBeInViewport({ratio: 1});
  }
  await page.setViewportSize({width: 1280, height: 768});
  await expect(nav).toBeHidden();
  await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).scrollPaddingBottom)).toBe("auto");
});

test("Más mantiene el cierre y cada acción enfocada visibles con texto al doble", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await page.emulateMedia({reducedMotion: "reduce"});
  await page.addInitScript(() => localStorage.setItem("app.locale.v1", "de"));
  await openApp(page, "/?tab=transactions");
  await expect(page.locator(".transactions-page .ui-statement-ledger")).toBeVisible();
  await page.evaluate(async () => {
    document.documentElement.style.fontSize = "32px";
    await document.fonts.ready;
  });
  const more = page.locator(".bottom-nav button").last();
  const sheet = page.locator("#more-sheet");
  const close = sheet.locator(".sheet-header button");
  const list = sheet.locator(".sheet-nav");
  const actions = list.getByRole("button");
  for (const [width, height] of [[320, 640], [512, 384], [568, 320]]) {
    await page.setViewportSize({width, height});
    const top = await page.evaluate(() => {
      window.scrollTo(0, 200);
      return window.scrollY;
    });
    expect(top).toBeGreaterThan(0);
    await more.press("Enter");
    await expect(close).toBeFocused();
    await expect(actions).toHaveCount(6);
    expect(await list.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
    await page.keyboard.press("Shift+Tab");
    await expect(actions.last()).toBeFocused();
    await expect(actions.last()).toBeInViewport({ratio: .99});
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    for (const action of await actions.all()) {
      await page.keyboard.press("Tab");
      await expect(action).toBeFocused();
      await expect(action).toBeInViewport({ratio: .99});
      await expect(close).toBeInViewport({ratio: 1});
    }
    await page.keyboard.press("Tab");
    await expect(close).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(more).toBeFocused();
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(top);
  }
});

test("las rutas secundarias tardan dos pulsaciones como máximo y la hoja anuncia la activa @chromium-only", async ({page}) => {
  test.setTimeout(60_000);
  await page.setViewportSize({width: 320, height: 844});
  await openApp(page);

  const nav = page.locator(".bottom-nav");
  const more = nav.getByRole("button", {name: "Más", exact: true});
  const secondarySections = [
    ["Plan", "planning"],
    ["Cuentas", "accounts"],
    ["Ajustes", "settings"],
  ] as const;

  for (const [label, tab] of secondarySections) {
    await more.click();
    const sheet = page.getByRole("dialog", {name: "Más secciones"});
    await expect(sheet).toBeVisible();
    const section = sheet.getByRole("button", {name: label, exact: true});
    await section.click();
    await expect(page).toHaveURL((url) => url.searchParams.get("tab") === tab);

    await more.click();
    expect.soft(await section.getAttribute("aria-current"), `${label} debe anunciar la ruta activa`).toBe("page");
    await page.keyboard.press("Escape");
    await expect(sheet).toBeHidden();
    await expect(more).toBeFocused();

    await nav.getByRole("button", {name: "Resumen", exact: true}).click();
    await expect(page).toHaveURL((url) => !url.searchParams.has("tab"));
    await expect(page.locator("#main-content .dashboard-cover")).toBeVisible();
  }

  const primarySections = [
    ["Movimientos", "transactions"],
    ["Revisión", "review"],
    ["Estadísticas", "statistics"],
  ] as const;
  for (const [label, tab] of primarySections) {
    await nav.getByRole("button", {name: label, exact: true}).click();
    await expect(page).toHaveURL((url) => url.searchParams.get("tab") === tab);
    await nav.getByRole("button", {name: "Resumen", exact: true}).click();
    await expect(page).toHaveURL((url) => !url.searchParams.has("tab"));
  }

});

test("abrir y cerrar Más conserva el scroll tras recibir la evolución del saldo @webkit-only", async ({page}) => {
  await page.setViewportSize({width: 390, height: 844});
  let resume!: () => void;
  const pending = new Promise<void>((resolve) => {resume = resolve;});
  await page.route("**/api/dashboard/overview/", async (route) => {
    await pending;
    await route.continue();
  });
  const scrollBefore = 240;
  try {
    await openApp(page);
    await expect(page.getByText("Cargando evolución…", {exact: true})).toBeVisible();
    await page.evaluate((top) => window.scrollTo(0, top), scrollBefore);
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  } finally {
    resume();
  }
  await expect(page.getByText("Cargando evolución…", {exact: true})).toHaveCount(0);
  expect(await page.evaluate(() => window.scrollY)).toBe(scrollBefore);

  const more = page.locator(".bottom-nav").getByRole("button", {name: "Más", exact: true});
  await more.click();
  const sheet = page.getByRole("dialog", {name: "Más secciones"});
  await expect(sheet).toBeVisible();
  expect(await page.evaluate(() => document.body.style.top)).toBe(`-${scrollBefore}px`);
  await page.keyboard.press("Escape");
  await expect(sheet).toBeHidden();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(scrollBefore);
  await expect(more).toBeFocused();
});

test("Movimientos y Revisión conservan filtros, detalle y fila de lectura al cambiar de pestaña", {tag: "@app-critical"}, async ({page, browserName}) => {
  await page.setViewportSize({width: 375, height: 535});
  await page.emulateMedia({reducedMotion: browserName === "webkit" ? "no-preference" : "reduce"});
  let insert = false;
  await page.route("**/api/transactions/**", async (route) => {
    if (!insert || new URL(route.request().url()).searchParams.get("q") !== "E2E") return route.continue();
    const response = await route.fetch();
    const payload = await response.json();
    const earlier = {...payload.results[0], id: 987654, description: "Nueva operación E2E"};
    await route.fulfill({response, json: {...payload, count: payload.count + 1, results: [earlier, ...payload.results]}});
  });
  await openApp(page, "/?tab=transactions&q=E2E");
  const bar = page.locator(".bottom-nav");
  const review = bar.getByRole("button", {name: "Revisión", exact: true});
  await expect(review).toHaveAccessibleDescription("4 operaciones pendientes");
  const row = page.locator("[data-ledger-item-id]").nth(4);
  await row.locator(".ui-statement-ledger__summary").click();
  const expanded = page.locator("[data-ledger-item-id].is-expanded");
  await expect(expanded).toBeVisible();
  const id = await expanded.getAttribute("data-ledger-item-id");
  const top = () => expanded.evaluate((element) => element.getBoundingClientRect().top);
  await expanded.evaluate((element) => window.scrollBy(0, element.getBoundingClientRect().top - 48));
  const before = await top();
  expect(await page.evaluate(() => window.scrollY)).toBeGreaterThan(0);

  await review.click();
  await expect(review.locator(".nav-count")).toHaveCount(0);
  await expect(page.locator("[data-review-item]")).toHaveCount(4);
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);
  const card = page.locator("[data-review-item]").first();
  const reviewId = await card.getAttribute("data-review-item");
  const expandedReview = page.locator('[data-review-item]:has(.review-identity[aria-expanded="true"])');
  const expectReviewDetail = async () => {
    await expect(expandedReview).toHaveCount(1);
    await expect(expandedReview).toHaveAttribute("data-review-item", reviewId!);
    await expect(expandedReview.locator('.review-identity[aria-expanded="true"]')).toBeVisible();
  };
  await card.locator(".review-identity").click();
  await expectReviewDetail();
  await page.evaluate(() => window.scrollTo(0, 94));
  const reviewTop = await page.evaluate(() => window.scrollY);
  expect(reviewTop).toBeGreaterThan(0);

  insert = true;
  await bar.getByRole("button", {name: "Movimientos", exact: true}).click();
  await expect(page).toHaveURL((url) => url.searchParams.get("q") === "E2E");
  await expect(page.getByText("Nueva operación E2E", {exact: true})).toBeVisible();
  await expect(expanded).toHaveAttribute("data-ledger-item-id", id!);
  await expect.poll(async () => Math.abs(await top() - before)).toBeLessThanOrEqual(1);
  // Hold a frame of the row animation while the list resizes. A second
  // alignment must not persist the temporary translation as a scroll.
  const drift = await expanded.evaluate(async row => {
    const list = row.closest("ol")!;
    const y = window.scrollY;
    const padding = list.style.paddingBottom;
    const frame = row.animate({transform: ["translateY(-16px)", "none"]}, 180);
    frame.pause();
    frame.currentTime = 0;
    list.style.paddingBottom = "1px";
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const shift = window.scrollY - y;
    frame.cancel();
    list.style.paddingBottom = padding;
    return shift;
  });
  expect(Math.abs(drift)).toBeLessThanOrEqual(1);
  await review.click();
  await expectReviewDetail();
  await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(reviewTop);
});

test("los accesos móviles de la cabecera y las opciones conservan su función @chromium-only", async ({page}) => {
  await page.setViewportSize({width: 320, height: 640});
  await openApp(page);
  const add = page.getByRole("button", {name: "Añadir movimiento", exact: true});
  await add.click();
  const form = page.locator(".composer-panel form");
  await expect(form).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();
  await page.getByRole("button", {name: "Más opciones de movimientos"}).click();
  await add.click();
  await expect(form).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(form).toBeHidden();

  const nav = page.locator(".bottom-nav");
  await nav.getByRole("button", {name: "Revisión", exact: true}).click();
  await page.getByRole("button", {name: "Más opciones de revisión"}).click();
  const options = page.getByRole("dialog", {name: "Revisión"});
  await expect(options.getByRole("button", {name: "Sincronizar banco"})).toBeVisible();
  await options.getByRole("group", {name: "Origen"}).getByRole("button", {name: "Banco", exact: true}).click();
  await expect(options).toBeHidden();
  await expect(page.locator('[data-review-item^="bank:"]').first()).toBeVisible();
  await expect(page.locator('[data-review-item^="csv:"]')).toHaveCount(0);
  await nav.getByRole("button", {name: "Más", exact: true}).click();
  await expect(page.getByRole("dialog", {name: "Más secciones"})).toBeVisible();
  await page.setViewportSize({width: 1024, height: 640});
  await expect(page.locator("#more-sheet")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => document.body.style.position)).toBe("");
});
