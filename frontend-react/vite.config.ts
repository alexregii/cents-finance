import {loadEnv} from "vite";
import {configDefaults, defineConfig} from "vitest/config";
import react from "@vitejs/plugin-react";
import {versionShell} from "./scripts/version-shell.mjs";

const runtime = globalThis as typeof globalThis & {process?: {platform?: string; env?: Record<string, string | undefined>}};
const isWindows = runtime.process?.platform === "win32";
const uiLabPreviewBuild = runtime.process?.env?.UI_LAB_PREVIEW_ONLY_BUILD === "1";

export default defineConfig(({mode}) => {
  const labTests = mode === "ui-lab-test";
  // The five excluded .ts files exercise browser APIs and need the same jsdom setup as JSX tests.
  const nodeTests = [
    "src/__tests__/!(api|api-contract|navigation|saved-transaction-views|transaction-model).test.ts",
    "src/__tests__/service-worker.test.mjs",
    "scripts/*.test.mjs",
  ];
  const exclude = [
    ...configDefaults.exclude,
    "e2e/**",
    ...(!labTests ? ["src/ui-lab/**"] : []),
  ];
  const apiTarget = loadEnv(mode, ".", "").VITE_API_TARGET || "http://127.0.0.1:8000";
  const proxy = {
    "/api": apiTarget,
    "/health/": apiTarget,
    "/adjuntos": apiTarget,
    "/exportar": apiTarget,
  };

  return {
  plugins: [react(), {
    name: "cents-version-shell",
    apply: "build",
    writeBundle({dir}, bundle) {
      if (dir && bundle["index.html"]) return versionShell(dir, bundle);
    },
  }],
  build: {
    chunkSizeWarningLimit: 1200,
    rollupOptions: {
      input: runtime.process?.env?.CENTS_PRODUCT_BUILD === "1" ? {main: "index.html"} : uiLabPreviewBuild ? {"ui-lab": "ui-lab.html"} : {
        main: "index.html",
        "ui-lab": "ui-lab.html",
      },
      output: {
        manualChunks(id) {
          const normalizedId = id.replace(/\\/g, "/");
          if (normalizedId.indexOf("/node_modules/ag-charts-") !== -1) return "statistics-ag-charts";
          if (normalizedId.indexOf("/node_modules/lucide-react/") !== -1) return "ui-icons";
        },
      },
    },
  },
  server: {
    proxy,
  },
  preview: {
    proxy,
  },
  test: {
    include: labTests ? ["src/ui-lab/**/*.test.{ts,tsx}"] : configDefaults.include,
    environment: "jsdom",
    exclude,
    projects: labTests ? undefined : [
      {test: {name: "node", environment: "node", pool: "vmThreads", include: nodeTests, exclude}},
      {extends: true, test: {name: "app", exclude: [...exclude, ...nodeTests]}},
    ],
    globals: true,
    setupFiles: ["./src/test-setup.ts"],
    pool: isWindows ? "vmThreads" : undefined,
    maxWorkers: isWindows ? 8 : 1,
    coverage: {
      provider: "v8",
      reportsDirectory: "./coverage",
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.{ts,tsx}"],
      exclude: [
        "src/__tests__/**",
        "src/ui-lab/**",
        "src/test-fixtures/**",
        "src/test-setup.ts",
        "src/**/*.d.ts",
        "src/**/*.types.ts",
      ],
      thresholds: {
        statements: 60,
        branches: 74,
        functions: 47,
        lines: 60,
      },
    },
  },
  };
});
