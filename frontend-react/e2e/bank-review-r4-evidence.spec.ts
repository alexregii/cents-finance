import {fileURLToPath} from "node:url";
import path from "node:path";
import fs from "node:fs";
import {expect, openApp, test} from "./helpers";

const evidenceDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../docs/evidence/r4-bank-migration");

test("genera evidencia Bank de R4 con datos E2E sintéticos", {tag: "@evidence"}, async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  fs.mkdirSync(evidenceDir, {recursive: true});
  const browser = testInfo.project.name;

  for (const [device, width] of [["desktop", 1280], ["mobile", 390]] as const) {
    await page.setViewportSize({width, height: 900});
    await openApp(page, "/?tab=review&focus=bank-review");
    const bank = page.getByRole("region", {name: "Cola bancaria"});
    await expect(bank.locator('[data-review-item^="bank:"]')).toHaveCount(2);
    await bank.screenshot({path: path.join(evidenceDir, `${device}-${width}-bank-normal-${browser}.png`), animations: "disabled"});
    await bank.locator('[data-review-item="bank:1"]').screenshot({path: path.join(evidenceDir, `${device}-${width}-bank-attention-${browser}.png`), animations: "disabled"});
  }
});
