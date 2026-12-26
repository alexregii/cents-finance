// @vitest-environment jsdom
import {afterEach, expect, it, vi} from "vitest";
import {observeScreen, screens, screenTiming, waitForData, waitForMountedScreens} from "./screen-readiness.mjs";

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.replaceChildren();
});

it("measures active review from the click and uses the catalog milestone only without batches", async () => {
  const label = "Revisar";
  document.body.innerHTML = `<button aria-label="${label}"></button><header class="app-header"><h1>Resumen</h1></header>
    <main><div data-cached-tab="review" aria-hidden="true">
      <div class="review-page" data-review-bank-ready="true" data-review-imports-ready="true"></div>
    </div></main>`;
  let now = 15;
  vi.stubGlobal("performance", {mark: () => ({startTime: 10}), now: () => now});
  observeScreen({name: "review", ready: screens.review.ready, label});
  const button = document.querySelector("button");
  button.click();
  button.setAttribute("aria-current", "page");
  document.querySelector("h1").textContent = label;
  await Promise.resolve();
  const marks = window.__screenLoadMilestones;
  expect(marks.map(mark => mark.heading)).toEqual(["click", "navigation", label]);
  document.querySelector("[data-cached-tab]").setAttribute("aria-hidden", "false");
  await Promise.resolve();
  expect(screenTiming(marks, 0).screen_ready_ms).toBe(5);
  expect(() => screenTiming(marks, 1, "review 1")).toThrow("review 1");
  now = 26;
  document.querySelector(".review-page").dataset.reviewRowsReady = "true";
  await Promise.resolve();
  expect(screenTiming(marks, 1).screen_ready_ms).toBe(16);
});

it("requires a successful response for the pending batch, including rows already prefetched", async () => {
  const batches = [];
  const ok = {status: () => 200};
  const seen = new Map([
    ["/api/bank-review/", ok],
    ["/api/imports/", {...ok, json: () => ({batches})}],
  ]);
  const page = {waitForResponse: vi.fn()};
  expect(await waitForData(page, seen, "review")).toBe(0);
  expect(page.waitForResponse).not.toHaveBeenCalled();
  batches.push({id: 1, pending_count: 0}, {id: 7, pending_count: 2});
  seen.set("/api/imports/7/rows/", {status: () => 503});
  await expect(waitForData(page, seen, "review")).rejects.toThrow("503");
  seen.set("/api/imports/7/rows/", ok);
  expect(await waitForData(page, seen, "review")).toBe(2);
});

it.each(["svg", "ag-charts"])("waits for the %s chart to have visible dimensions without a cached panel", async engine => {
  const {label, ready} = screens.statistics;
  document.body.innerHTML = `<button aria-label="${label}"></button><header class="app-header"><h1>${label}</h1></header>
    <main><div class="stats-view" data-chart-engine="${engine}" aria-busy="true">
      <svg class="donut-svg"></svg><div class="ag-donut-shell"><canvas></canvas></div></div></main>`;
  vi.stubGlobal("performance", {mark: () => ({startTime: 10}), now: () => 20});
  const frame = vi.fn(() => 1);
  vi.stubGlobal("requestAnimationFrame", frame);
  observeScreen({name: "statistics", label, ready});
  document.querySelector("button").click();
  expect(document.querySelector(ready)).toBeNull();
  document.querySelector(".stats-view").setAttribute("aria-busy", "false");
  await Promise.resolve();
  const chart = document.querySelector(ready);
  expect(chart.localName).toBe(engine === "svg" ? "svg" : "canvas");
  expect(() => screenTiming(window.__screenLoadMilestones)).toThrow("medición inválida");
  chart.getBoundingClientRect = () => ({width: 200, height: 200});
  frame.mock.calls[0][0]();
  expect(screenTiming(window.__screenLoadMilestones).screen_ready_ms).toBe(10);
});

it("waits for ledger data and the lazy chart while review can stay dormant", async () => {
  document.body.innerHTML = `<div class="database-screen-cache">
    <div data-cached-tab="review"></div>
    <div data-cached-tab="transactions"><div class="transactions-page" aria-busy="false" data-screen-ready="false"><div data-transaction-count></div></div></div>
    <div data-cached-tab="statistics"><div class="stats-view" data-chart-engine="svg" aria-busy="false">
      <figure class="category-donut" data-interactive="true"><div class="donut-empty-ring"></div></figure>
    </div></div></div>`;
  const selectors = [];
  await waitForMountedScreens({locator: selector => ({waitFor: ({state}) => {
    expect(state).toBe("attached");
    selectors.push(selector);
  }})});
  const found = () => selectors.filter(selector => document.querySelector(selector)).length;
  expect(found()).toBe(1);
  document.querySelector(".transactions-page").dataset.screenReady = "true";
  expect(found()).toBe(2);
  const chart = document.querySelector("figure");
  chart.innerHTML = '<svg class="donut-svg"></svg>';
  expect(found()).toBe(3);
  chart.innerHTML = "";
  chart.dataset.interactive = "false";
  expect(found()).toBe(3);
});
