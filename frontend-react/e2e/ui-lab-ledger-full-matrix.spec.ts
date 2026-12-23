import {test} from "playwright/test";
import {expectCheckpointFixes, expectCompleteArchetype, expectLedgerGeometry, expectLedgerStates, openLedger, runUiLabSteps} from "./ui-lab-helpers";

const scenarios = [
  {theme: "mineral", width: 393},
  {theme: "basalt", width: 1280},
] as const;

test.describe("composición completa por riesgo M7", {tag: "@full"}, () => {
  for (const scenario of scenarios) {
    test(`${scenario.theme} ${scenario.width} — contratos completos`, async ({browser}, testInfo) => {
      test.setTimeout(90_000);
      await runUiLabSteps(
        browser,
        [{
          title: `${scenario.theme} ${scenario.width} — contratos completos`,
          timeout: 90_000,
          hasTouch: true,
          viewport: {width: scenario.width, height: 900},
          theme: scenario.theme,
          width: scenario.width,
        }],
        async ({theme, width}, page) => {
          await openLedger(page, `${theme}-${width}`);
          await page.getByLabel("Tema del experimento").selectOption(theme);
          await expectLedgerGeometry(page);
          await expectCompleteArchetype(page, testInfo);
          await expectCheckpointFixes(page, testInfo);
          await expectLedgerStates(page);
          await testInfo.attach(`matriz-m7-${theme}-${width}`, {
            body: JSON.stringify({
              theme,
              width,
              engine: testInfo.project.name,
              states: ["many", "few", "empty", "loading", "error", "first", "middle", "last"],
            }),
            contentType: "application/json",
          });
        },
      );
    });
  }
});
