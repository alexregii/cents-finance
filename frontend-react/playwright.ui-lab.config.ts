import {defineConfig} from "playwright/test";
import {randomInt} from "node:crypto";
import {fileURLToPath} from "node:url";
import os from "node:os";
import path from "node:path";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const projectDir = path.resolve(frontendDir, "..");
const e2eDir = path.join(projectDir, ".e2e-ui-lab");
const port = Number(process.env.E2E_UI_LAB_PORT ?? randomInt(43_000, 44_000));
process.env.E2E_UI_LAB_PORT = String(port);
const baseURL = process.env.UI_LAB_BASE_URL ?? `http://127.0.0.1:${port}`;
const defaultWorkers = Math.min(4, Math.max(2, os.cpus().length));
const requestedWorkers = Number(process.env.UI_LAB_WORKERS ?? defaultWorkers);
const workers = Number.isInteger(requestedWorkers) && requestedWorkers > 0 ? requestedWorkers : defaultWorkers;
const browserChannel = process.env.PLAYWRIGHT_BROWSER_CHANNEL;
const buildToken = `${process.pid}-${Date.now()}`;

export default defineConfig({
  testDir: "./e2e",
  testMatch: /ui-lab-.*\.spec\.ts/,
  fullyParallel: true,
  workers,
  timeout: 30_000,
  expect: {
    timeout: 8_000,
    toHaveScreenshot: {
      animations: "disabled",
      caret: "hide",
      maxDiffPixelRatio: 0.005,
      scale: "css",
    },
  },
  outputDir: path.join(e2eDir, "results"),
  snapshotPathTemplate: "{testDir}/screenshots/{arg}{ext}",
  reporter: process.env.CI ? [["line"], ["html", {outputFolder: path.join(e2eDir, "report"), open: "never"}]] : "line",
  use: {
    baseURL,
    colorScheme: "light",
    locale: "es-ES",
    reducedMotion: "no-preference",
    serviceWorkers: "block",
    trace: "retain-on-failure",
    screenshot: "only-on-failure",
    video: "off",
  },
  projects: [
    {name: "chromium", use: {browserName: "chromium", ...(browserChannel ? {channel: browserChannel} : {})}},
    {name: "webkit", use: {browserName: "webkit"}},
  ],
  webServer: process.env.UI_LAB_BASE_URL ? undefined : {
    command: `"${process.execPath}" e2e/serve-preview.mjs --port ${port}`,
    cwd: frontendDir,
    env: {...process.env, E2E_BUILD_TOKEN: buildToken, UI_LAB_PREVIEW_ONLY_BUILD: "1"},
    url: `${baseURL}/ui-lab.html`,
    reuseExistingServer: false,
    timeout: 60_000,
  },
});
