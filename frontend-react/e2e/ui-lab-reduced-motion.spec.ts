import {expect, test} from "playwright/test";
import {openLedger} from "./ui-lab-helpers";

test.describe("movimiento reducido explícito", {tag: "@reduced-motion"}, () => {
  test.use({hasTouch: true});

  test("la ilustración y el detalle se animan solo al desplegar y respetan la preferencia del dispositivo", {tag: "@full"}, async ({page}) => {
    await page.emulateMedia({reducedMotion: "no-preference"});
    await openLedger(page, "row-motion");
    const first = page.locator(".ui-statement-ledger__row").first();
    const trigger = first.locator(".ui-overflow-menu__trigger");
    const animations = () => first.evaluate((row) =>
      [".ui-movement-illustration", ".ui-overflow-menu__panel"].map((selector) => {
        const {animationName, animationDuration} = getComputedStyle(row.querySelector(selector)!);
        return [animationName, Number.parseFloat(animationDuration)];
      }));

    await trigger.tap();
    await expect(first.locator(".ui-statement-ledger__detail")).toBeVisible();
    expect(await animations()).toEqual([["ui-ledger-illustration", 0.28], ["ui-ledger-unfold", 0.21]]);
    await trigger.tap();
    await expect(first.locator(".ui-movement-illustration")).toHaveCSS("animation-name", "none");
    await page.emulateMedia({reducedMotion: "reduce"});
    await trigger.tap();
    await expect(first.locator(".ui-statement-ledger__detail")).toBeVisible();
    expect((await animations()).map(([name]) => name)).toEqual(["none", "none"]);
  });

  test("desactiva el motion no esencial del ledger", {tag: "@full"}, async ({page}) => {
    await page.setViewportSize({width: 393, height: 900});
    await openLedger(page, "reduced-motion");
    await page.getByLabel("Tema del experimento").selectOption("mineral");
    await page.emulateMedia({reducedMotion: "reduce"});

    const first = page.locator(".ui-statement-ledger__row").first();
    const motion = () => first.evaluate((row) => {
      const current = row.querySelector<HTMLElement>(".ui-statement-ledger__menu, .ui-statement-ledger__selection")!;
      return {
        instantaneous: parseFloat(getComputedStyle(current).transitionDuration) <= 0.01,
        running: current.getAnimations({subtree: true}).filter((animation) =>
          animation.playState === "running" && Number(animation.effect?.getTiming().duration) > 10).length,
      };
    });
    expect(await motion()).toEqual({instantaneous: true, running: 0});
    await page.getByRole("button", {name: "Seleccionar", exact: true}).tap();
    await expect(first.getByRole("checkbox")).toBeVisible();
    expect(await motion()).toEqual({instantaneous: true, running: 0});
    const summary = page.locator(".ui-selection-toolbar__summary");
    await expect(summary).toBeVisible();
    const summaryMotion = await summary.evaluate((element) => {
      const style = getComputedStyle(element);
      return {duration: Number.parseFloat(style.transitionDuration), property: style.transitionProperty};
    });
    expect(summaryMotion.duration).toBeLessThanOrEqual(0.01);
    expect(summaryMotion.property).toBe("none");
  });
});
