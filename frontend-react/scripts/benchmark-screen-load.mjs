import {createHash} from "node:crypto";
import {chromium} from "playwright";
import {
  observeScreen, reviewWithRows, screens, screenTiming, waitForActiveScreen, waitForData, waitForMountedScreens,
} from "./screen-readiness.mjs";

const argument = (name, fallback) => {
  const index = process.argv.indexOf(name);
  return index < 0 ? fallback : process.argv[index + 1];
};

const baseUrl = argument("--base-url", "http://127.0.0.1:15177").replace(/\/$/, "");
const iterations = Number(argument("--iterations", "10"));
const traceFirst = process.argv.includes("--trace-first");
const reducedMotion = process.argv.includes("--reduced-motion");
const waitPrefetch = process.argv.includes("--wait-prefetch");
const waitAllPreloaded = process.argv.includes("--wait-all-preloaded");
const hoverMs = Number(argument("--hover-ms", "0"));
const selectedScreen = argument("--screen", null);
if (!Number.isInteger(iterations) || iterations < 3) throw new Error("--iterations debe ser >= 3");
if (!Number.isFinite(hoverMs) || hoverMs < 0) throw new Error("--hover-ms debe ser >= 0");

const targets = Object.keys(screens).filter(name => selectedScreen === null || name === selectedScreen);
if (!targets.length) throw new Error(`--screen desconocida: ${selectedScreen}. Opciones: ${Object.keys(screens).join(", ")}`);

const csvRowsPath = /^\/api\/imports\/\d+\/rows\/$/;

const percentile = (values, fraction) => {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1))];
};
const summarize = (values) => ({
  samples: values.length,
  p50_ms: Number(percentile(values, 0.5).toFixed(1)),
  p95_ms: Number(percentile(values, 0.95).toFixed(1)),
  mean_ms: Number((values.reduce((sum, value) => sum + value, 0) / values.length).toFixed(1)),
  min_ms: Number(Math.min(...values).toFixed(1)),
  max_ms: Number(Math.max(...values).toFixed(1)),
});

const contentSnapshot = async (page, screen, csvBatches) => {
  const cachedRoot = page.locator(`[data-cached-tab="${screen}"]`);
  const root = await cachedRoot.count() ? cachedRoot : page.locator("main");
  if (screen === "transactions") return root.evaluate((element) => ({
    ledgerRows: element.querySelectorAll(".ui-statement-ledger__row").length,
    paginationControls: element.querySelectorAll(".ui-ledger-pagination__nav-button").length,
  }));
  if (screen === "review") return root.evaluate((element, batches) => ({
    bankReviewItems: element.querySelectorAll('.review-workspace [data-review-item^="bank:"]').length,
    csvBatches: batches,
    csvRows: element.querySelectorAll('.review-workspace [data-review-item^="csv:"]').length,
  }), csvBatches);
  return root.evaluate((element) => ({
    donutSegments: element.querySelectorAll(".stats-chart-card .donut-segment").length,
    categoryLinks: element.querySelectorAll(".stats-category-panel .stats-category-quick-links li a").length,
    chartCanvasCount: element.querySelectorAll("canvas").length,
    monthlyDisclosureRows: element.querySelectorAll(".monthly-series-table tbody tr").length,
    categoryDisclosureRows: element.querySelectorAll(".category-summary-table tbody tr").length,
    categoryMatrixRows: element.querySelectorAll(".stats-category-matrix tbody tr").length,
    advancedAnalysisSections: element.querySelectorAll(".stats-advanced-analysis-content > *").length,
  }));
};

const apiShape = (pathname, payload) => {
  if (pathname === "/api/transactions/" || csvRowsPath.test(pathname)) return {
    pageRecords: payload.results?.length ?? 0,
    totalRecords: payload.count ?? 0,
    pages: payload.num_pages ?? 0,
  };
  if (pathname === "/api/bank-review/") return {
    records: payload.rows?.length ?? 0,
    pendingRecords: payload.rows?.filter((row) => row.status === "pending").length ?? 0,
    categories: payload.categories?.length ?? 0,
  };
  if (pathname === "/api/imports/") return {batches: payload.batches?.length ?? 0};
  if (pathname === "/api/statistics/") return {
    monthlyPoints: payload.monthly_series?.length ?? 0,
    categoryFamilies: payload.categories?.length ?? 0,
    advancedFamilies: payload.analysis?.category_matrix?.rows?.length ?? 0,
    advancedMonths: payload.analysis?.category_matrix?.months?.length ?? 0,
    hasCoverage: Boolean(payload.coverage),
    hasDataQuality: Boolean(payload.data_quality),
  };
  return undefined;
};

const browser = await chromium.launch({headless: true});
const results = {};
try {
  for (const name of targets) {
    const {label, ready} = screens[name];
    let content;
    const samples = [];
    const visibleReadySamples = [];
    let trace;
    for (let index = 0; index < iterations; index += 1) {
      const context = await browser.newContext({
        viewport: {width: 1365, height: 900},
        locale: "es-ES",
        reducedMotion: reducedMotion ? "reduce" : "no-preference",
        serviceWorkers: "block",
      });
      const page = await context.newPage();
      const seen = new Map();
      const traced = [];
      page.on("response", response => {
        const {pathname} = new URL(response.url());
        const relevant = name === "review"
          ? pathname === "/api/bank-review/" || pathname === "/api/imports/" || csvRowsPath.test(pathname)
          : pathname === `/api/${name}/`;
        if (!relevant) return;
        if (!seen.has(pathname)) seen.set(pathname, response);
        if (traceFirst && index === 0) traced.push(response);
      });
      await page.addInitScript(observeScreen, {name, label, ready});
      if (waitAllPreloaded || (traceFirst && index === 0)) await page.addInitScript(() => {
        window.__screenLoadTasks = [];
        new PerformanceObserver((list) => {
          list.getEntries().forEach((entry) => window.__screenLoadTasks.push({
            start: entry.startTime,
            duration: entry.duration,
            attribution: entry.attribution.map((item) => ({
              name: item.name,
              entryType: item.entryType,
              containerType: item.containerType,
              containerName: item.containerName,
              containerId: item.containerId,
              containerSrc: item.containerSrc,
            })),
          }));
        }).observe({type: "longtask", buffered: true});
      });
      const pageErrors = [];
      page.on("pageerror", (error) => pageErrors.push(error.message));
      await page.goto(`${baseUrl}/`, {waitUntil: "domcontentloaded"});
      await page.getByRole("heading", {name: "Resumen", exact: true}).waitFor({state: "visible"});
      if (waitAllPreloaded) {
        await waitForMountedScreens(page);
        await page.waitForFunction(() => {
          const tasks = window.__screenLoadTasks || [];
          const now = performance.now();
          return tasks.every((task) => now - (task.start + task.duration) >= 400);
        }, null, {timeout: 15_000});
      }
      const navigation = page.getByRole("navigation", {name: "Navegación principal de escritorio"});
      let csvBatches;
      if (waitPrefetch) csvBatches = await waitForData(page, seen, name);
      const target = navigation.getByRole("button", {name: label, exact: true});
      if (hoverMs > 0) {
        await target.hover();
        await page.waitForTimeout(hoverMs);
      }
      const started = performance.now();
      await target.click();
      if (!waitPrefetch) csvBatches = await waitForData(page, seen, name);
      await waitForActiveScreen(page, name, csvBatches ? reviewWithRows : ready);
      if (name === "statistics" && await page.locator('.stats-chart-card .category-donut[data-interactive="true"]').count()) {
        await page.getByRole("navigation", {name: "Abrir movimientos por familia principal"}).waitFor();
      }
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      samples.push(performance.now() - started);
      const milestones = await page.evaluate(() => window.__screenLoadMilestones);
      const timing = screenTiming(milestones, csvBatches, `${name}, iteración ${index + 1}`);
      visibleReadySamples.push(timing.screen_ready_ms);
      if (traceFirst && index === 0) {
        trace = await page.evaluate(() => {
          const start = performance.getEntriesByName("screen-load-click").at(-1).startTime;
          return {
            browser_elapsed_ms: Number((performance.now() - start).toFixed(1)),
            long_tasks: window.__screenLoadTasks.map(({start: taskStart, duration, attribution}) => ({
              start_ms: Number((taskStart - start).toFixed(1)),
              duration_ms: Number(duration.toFixed(1)),
              attribution,
            })),
            resources: performance.getEntriesByType("resource")
              .filter((entry) => entry.startTime >= Math.max(0, start - 1_500) && entry.responseEnd >= start)
              .map((entry) => ({
                path: new URL(entry.name).pathname,
                type: entry.initiatorType,
                start_ms: Number((entry.startTime - start).toFixed(1)),
                duration_ms: Number(entry.duration.toFixed(1)),
                transfer_bytes: entry.transferSize,
              })),
          };
        });
        trace.screen_ready_ms = Number(timing.screen_ready_ms.toFixed(1));
        trace.milestones = timing.milestones;
        trace.api_responses = await Promise.all(traced.map(async response => {
          const {pathname, search} = new URL(response.url());
          const body = await response.body();
          return {
            url: pathname + search,
            status: response.status(),
            bytes: body.byteLength,
            sha256: createHash("sha256").update(body).digest("hex"),
            structure: apiShape(pathname, JSON.parse(body.toString("utf8"))),
          };
        }));
      }
      if (pageErrors.length) throw new Error(`${name}: ${pageErrors.join(" | ")}`);
      if (index === 0) content = await contentSnapshot(page, name, csvBatches);
      await context.close();
    }
    results[name] = {
      ...summarize(samples),
      browser_visible_ready: summarize(visibleReadySamples),
      content,
      ...(trace ? {trace} : {}),
    };
  }
} finally {
  await browser.close();
}

console.log(JSON.stringify({generated_at: new Date().toISOString(), base_url: baseUrl, iterations, awaited_prefetch: waitPrefetch, waited_all_preloaded: waitAllPreloaded, hover_ms: hoverMs, screens: results}, null, 2));
