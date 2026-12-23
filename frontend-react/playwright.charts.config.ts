import {defineConfig} from "playwright/test";
import {execFileSync} from "node:child_process";
import {e2eDir} from "./e2e/backend-tools.mjs";
import {randomInt} from "node:crypto";
import {fileURLToPath} from "node:url";
import path from "node:path";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const runId = process.env.E2E_BUILD_TOKEN || `${process.pid}-${Date.now()}`;
const apiPort = randomInt(16_000, 17_000);
const frontendPort = Number(process.env.E2E_CHART_FRONTEND_PORT ?? randomInt(41_000, 42_000));
const databasePath = path.join(e2eDir, `playwright-charts-${runId}.sqlite3`);
process.env.E2E_BUILD_TOKEN = runId;
process.env.E2E_CHART_FRONTEND_PORT = String(frontendPort);
if (!process.argv.includes("--list") && !process.env.TEST_WORKER_INDEX) {
  execFileSync(process.execPath, ["e2e/serve-preview.mjs", "--prepare-only"], {cwd: frontendDir, stdio: "inherit"});
}

export default defineConfig({
  testDir: "./e2e",
  testMatch: "chart-engines.spec.ts",
  fullyParallel: false,
  workers: 1,
  projects: [
    {name: "chromium", use: {browserName: "chromium"}},
    {name: "webkit", use: {browserName: "webkit"}},
  ],
  timeout: 45_000,
  expect: {timeout: 10_000},
  outputDir: path.join(e2eDir, "chart-results"),
  reporter: "line",
  use: {
    baseURL: `http://127.0.0.1:${frontendPort}`,
    colorScheme: "light",
    locale: "es-ES",
    reducedMotion: "no-preference",
    serviceWorkers: "block",
    trace: "retain-on-failure",
  },
  webServer: [
    {
      command: `"${process.execPath}" e2e/start-backend.mjs --port ${apiPort}`,
      cwd: frontendDir,
      env: {
        ...process.env,
        E2E_BUILD_TOKEN: runId,
        E2E_TEST_MODE: "1",
        E2E_AUTH_TEST_MODE: "0",
        E2E_FRONTEND_PORT: String(frontendPort),
        E2E_SEED_DATABASE_PATH: path.join(e2eDir, `playwright-charts-${runId}.seed.sqlite3`),
        DATABASE_PATH: databasePath,
        MEDIA_ROOT: path.join(e2eDir, `charts-media-${runId}`),
      },
      url: `http://127.0.0.1:${apiPort}/api/bootstrap/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `"${process.execPath}" e2e/serve-preview.mjs --port ${frontendPort}`,
      cwd: frontendDir,
      env: {...process.env, E2E_BUILD_TOKEN: runId, VITE_API_TARGET: `http://127.0.0.1:${apiPort}`},
      url: `http://127.0.0.1:${frontendPort}/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `"${process.execPath}" e2e/serve-preview.mjs --port ${frontendPort + 1}`,
      cwd: frontendDir,
      env: {...process.env, E2E_BUILD_TOKEN: runId, VITE_API_TARGET: `http://127.0.0.1:${apiPort}`},
      url: `http://127.0.0.1:${frontendPort + 1}/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `"${process.execPath}" e2e/serve-preview.mjs --port ${frontendPort + 2}`,
      cwd: frontendDir,
      env: {...process.env, E2E_BUILD_TOKEN: runId, VITE_API_TARGET: `http://127.0.0.1:${apiPort}`},
      url: `http://127.0.0.1:${frontendPort + 2}/`,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
});
