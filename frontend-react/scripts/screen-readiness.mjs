export const screens = {
  transactions: {
    label: "Movimientos",
    ready: '.transactions-page[data-screen-ready="true"][aria-busy="false"] [data-transaction-count]',
  },
  review: {
    label: "Revisión",
    ready: '.review-page[data-review-bank-ready="true"][data-review-imports-ready="true"]',
  },
  statistics: {
    label: "Estadísticas",
    ready: ':is(.stats-view[aria-busy="false"][data-chart-engine="svg"] .donut-svg, '
      + '.stats-view[aria-busy="false"][data-chart-engine="ag-charts"] .ag-donut-shell canvas, '
      + '.stats-view[aria-busy="false"] .category-donut[data-interactive="false"], '
      + '.stats-view[aria-busy="false"] > .empty-state)',
  },
};

export async function waitForData(page, seen, name) {
  const responseFor = async (path) => {
    const response = seen.get(path) ?? await page.waitForResponse(item => new URL(item.url()).pathname === path, {timeout: 15_000});
    if (response.status() !== 200) throw new Error(`${name}: ${path} respondió ${response.status()}`);
    return response;
  };
  if (name !== "review") {
    await responseFor(`/api/${name}/`);
    return;
  }
  const [catalog] = await Promise.all([responseFor("/api/imports/"), responseFor("/api/bank-review/")]);
  const {batches} = await catalog.json();
  if (!Array.isArray(batches)) throw new Error("review: catálogo CSV inválido");
  if (batches.length) {
    const batch = batches.find(item => item.pending_count > 0) ?? batches[0];
    await responseFor(`/api/imports/${batch.id}/rows/`);
  }
  return batches.length;
}

export function waitForMountedScreens(page) {
  // Review defers its reads until activation. The other hidden views must
  // finish rendering their data, including the lazy statistics chart.
  return Promise.all(Object.entries(screens).map(([tab, {ready}]) => {
    const root = `.database-screen-cache [data-cached-tab="${tab}"]`;
    return page.locator(tab === "review" ? root : `${root} ${ready}`).waitFor({state: "attached"});
  }));
}

export const reviewWithRows = screens.review.ready + '[data-review-rows-ready="true"]';

export async function waitForActiveScreen(page, name, selector = screens[name].ready) {
  const {label} = screens[name];
  await page.getByRole("heading", {name: label, level: 1, exact: true}).waitFor();
  await page.locator(`main .motion-page:not([aria-hidden="true"]) ${selector}`).first().waitFor();
}

// Playwright serializes this function into the document before navigation.
export function observeScreen({name, label, ready}) {
  const milestones = [];
  window.__screenLoadMilestones = milestones;
  const record = (heading, time = performance.now()) => {
    if (!milestones.some(item => item.heading === heading)) milestones.push({heading, time});
  };
  let frame;
  function check() {
    if (document.querySelector(`button[aria-current="page"][aria-label="${label}"]`)) record("navigation");
    if (document.querySelector(".app-header h1")?.textContent.trim() !== label) return;
    record(label);
    const root = document.querySelector(`[data-cached-tab="${name}"]`) ?? document.querySelector("main");
    if (!root || root.inert || root.getAttribute("aria-hidden") === "true") return;
    const target = root.querySelector(ready);
    if (!target) return;
    // The catalog response determines which of these DOM transitions completes review.
    if (name === "review" && target.getAttribute("data-review-rows-ready") !== "true") {
      record("review-catalog");
      return;
    }
    if (name === "statistics") {
      const {width, height} = target.getBoundingClientRect();
      if (!width || !height || getComputedStyle(target).visibility !== "visible") {
        if (!frame) frame = requestAnimationFrame(() => {frame = undefined; check();});
        return;
      }
    }
    record("screen-ready");
    observer.disconnect();
    if (frame) cancelAnimationFrame(frame);
  }
  const observer = new MutationObserver(check);
  function onClick(event) {
    if (event.target.closest("button")?.getAttribute("aria-label") !== label) return;
    document.removeEventListener("click", onClick, true);
    record("click", performance.mark("screen-load-click").startTime);
    observer.observe(document, {
      attributeFilter: ["aria-current", "aria-busy", "aria-hidden", "inert", "data-screen-ready",
        "data-review-bank-ready", "data-review-imports-ready", "data-review-rows-ready", "data-chart-engine"],
      childList: true, characterData: true, subtree: true,
    });
  }
  document.addEventListener("click", onClick, true);
}

export function screenTiming(milestones, csvBatches, sample) {
  const start = milestones.find(item => item.heading === "click")?.time;
  const event = csvBatches === 0 ? "review-catalog" : "screen-ready";
  const ready = milestones.find(item => item.heading === event)?.time;
  if (!Number.isFinite(ready - start) || ready < start) {
    throw new Error(`${sample}: medición inválida (click=${start}, ${event}=${ready})`);
  }
  return {
    screen_ready_ms: ready - start,
    milestones: milestones.map(({heading, time}) => ({
      event: heading === event ? "screen-ready" : heading,
      start_ms: Number((time - start).toFixed(1)),
    })),
  };
}
