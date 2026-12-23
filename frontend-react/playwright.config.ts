import {defineConfig, type PlaywrightTestConfig} from "playwright/test";
import {randomInt} from "node:crypto";
import {execFileSync} from "node:child_process";
import {fileURLToPath} from "node:url";
import {e2eDir, workerDatabase} from "./e2e/backend-tools.mjs";
import os from "node:os";
import path from "node:path";

const frontendDir = path.dirname(fileURLToPath(import.meta.url));
const browserChannel = process.env.PLAYWRIGHT_BROWSER_CHANNEL;
const snapshotSet = process.env.E2E_SNAPSHOT_SET || (process.platform === "linux" ? "circleci-linux" : "");
const authTestMode = process.env.E2E_AUTH_MODE === "1";
const rustServer = process.env.E2E_RUST_SERVER;
const defaultWorkers = Math.min(4, Math.max(2, Math.floor(os.cpus().length / 2)));
const requestedWorkers = Number(process.env.PLAYWRIGHT_WORKERS ?? defaultWorkers);
const workers = Number.isInteger(requestedWorkers) && requestedWorkers > 0 ? requestedWorkers : defaultWorkers;
const buildToken = process.env.E2E_BUILD_TOKEN || `${process.pid}-${Date.now()}`;
const apiPortBase = Number(process.env.E2E_API_PORT_BASE ?? randomInt(20_000, 28_000));
const frontendPortBase = Number(process.env.E2E_FRONTEND_PORT_BASE ?? randomInt(30_000, 38_000));
if (!/^[A-Za-z0-9_-]{1,80}$/.test(buildToken)) throw new Error("E2E_BUILD_TOKEN solo admite letras ASCII, números, guion y guion bajo (1-80 caracteres).");
process.env.E2E_API_PORT_BASE = String(apiPortBase);
process.env.E2E_FRONTEND_PORT_BASE = String(frontendPortBase);
process.env.E2E_BUILD_TOKEN = buildToken;
process.env.E2E_AUTH_TEST_MODE = authTestMode ? "1" : "0";
// Discovery must also work in a clean checkout before any Rust binaries exist.
if (!process.argv.includes("--list") && !process.env.TEST_WORKER_INDEX && !process.env.CSS_BASELINE_REF) {
  execFileSync(process.execPath, ["e2e/serve-preview.mjs", "--prepare-only"], {
    cwd: frontendDir,
    env: {...process.env, E2E_BUILD_TOKEN: buildToken},
    stdio: "inherit",
  });
}

function backendServer({apiPort, frontendPort}: {apiPort: number; frontendPort: number}) {
  const databasePath = workerDatabase(apiPort);
  const mediaRoot = path.join(e2eDir, `${authTestMode ? "auth-media" : "media"}-${apiPort}`);
  return {
    command: `"${process.execPath}" e2e/start-backend.mjs --port ${apiPort}`,
    cwd: frontendDir,
    env: {
      DATABASE_PATH: databasePath,
      MEDIA_ROOT: mediaRoot,
      E2E_BUILD_TOKEN: buildToken,
      E2E_AUTH_TEST_MODE: authTestMode ? "1" : "0",
      ...(rustServer ? {E2E_RUST_SERVER: rustServer} : {}),
      ...(process.env.RUST_NATIVE_BIN_DIR ? {RUST_NATIVE_BIN_DIR: process.env.RUST_NATIVE_BIN_DIR} : {}),
      E2E_FRONTEND_PORT: String(frontendPort),
      E2E_SEED_DATABASE_PATH: databasePath.replace(/\.sqlite3$/i, ".seed.sqlite3"),
    },
    url: `http://127.0.0.1:${apiPort}/api/auth/session/`,
    reuseExistingServer: false,
    timeout: 60_000,
  };
}

function frontendServer({apiPort, frontendPort}: {apiPort: number; frontendPort: number}) {
  const command = process.env.CSS_BASELINE_REF
    ? `"${process.execPath}" "${path.join(frontendDir, "node_modules", "vite", "bin", "vite.js")}" --config vite.config.ts --host 127.0.0.1 --port ${frontendPort} --strictPort`
    : `"${process.execPath}" e2e/serve-preview.mjs --port ${frontendPort}`;
  return {
    command,
    cwd: frontendDir,
    env: {
      ...process.env,
      E2E_BUILD_TOKEN: buildToken,
      VITE_API_TARGET: `http://127.0.0.1:${apiPort}`,
    },
    url: `http://127.0.0.1:${frontendPort}/`,
    reuseExistingServer: false,
    timeout: 60_000,
  };
}

function workerServers(workerCount: number, selectedProject?: "chromium" | "webkit") {
  const servers = [];
  const projectCount = selectedProject ? 1 : 2;
  for (let projectIndex = 0; projectIndex < projectCount; projectIndex += 1) {
    for (let workerIndex = 0; workerIndex < workerCount; workerIndex += 1) {
      const slot = projectIndex * workerCount + workerIndex;
      const apiPort = apiPortBase + slot;
      const frontendPort = frontendPortBase + slot;
      servers.push(backendServer({apiPort, frontendPort}));
      servers.push(frontendServer({apiPort, frontendPort}));
    }
  }
  return servers;
}

const allProjects: NonNullable<PlaywrightTestConfig["projects"]> = [
  {name: "chromium", grepInvert: /@webkit-only/, use: {browserName: "chromium", ...(browserChannel ? {channel: browserChannel} : {})}},
  {name: "webkit", grepInvert: /@chromium-only/, use: {browserName: "webkit"}},
];

export function createAppConfig(projectFilter?: "chromium" | "webkit") {
  const webkitSlotOffset = projectFilter === "webkit" ? 0 : workers;
  process.env.E2E_API_PORT_BASE = String(apiPortBase);
  process.env.E2E_FRONTEND_PORT_BASE = String(frontendPortBase);
  process.env.E2E_PROJECT_WORKERS = String(workers);
  process.env.E2E_WEBKIT_SLOT_OFFSET = String(webkitSlotOffset);
  process.env.E2E_SLOT_COUNT = String(projectFilter ? workers : workers * 2);
  return defineConfig({
    testDir: "./e2e",
    testIgnore: [/ui-lab-.*\.spec\.ts/, /chart-engines\.spec\.ts/, ...(authTestMode ? [] : [/auth\.spec\.ts/])],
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
    snapshotPathTemplate: snapshotSet ? `{testDir}/screenshots/${snapshotSet}/{arg}{ext}` : "{testDir}/screenshots/{arg}{ext}",
    reporter: process.env.CI ? [["line"], ["html", {outputFolder: path.join(e2eDir, "report"), open: "never"}]] : "line",
    use: {
      baseURL: "http://127.0.0.1:15173",
      browserName: "chromium",
      colorScheme: "light",
      locale: "es-ES",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
      trace: "retain-on-failure",
      screenshot: "only-on-failure",
      video: "off",
    },
    projects: projectFilter ? allProjects.filter((project) => project.name === projectFilter) : allProjects,
    webServer: workerServers(workers, projectFilter),
  });
}

export default createAppConfig();
