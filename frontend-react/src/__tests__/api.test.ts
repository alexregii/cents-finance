import {savePayload, clearStoredPayloads} from "../shared/api/offline";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {bootstrapApi} from "../app/bootstrapApi";
import {prefetchDatabaseScreen} from "../app/prefetchScreenData";
import {statisticsApi} from "../features/statistics/api";
import {transactionsApi} from "../features/transactions/api";
import {planningApi} from "../features/planning/api";
import {reviewApi} from "../features/review/api";
import {accountsApi} from "../features/accounts/api";
import {settingsApi} from "../features/settings/api";
import {afterPendingInvalidations, AUTH_INVALIDATED_EVENT, clearOfflineData, clearSession, readCachedGet, request, sessionLifetime} from "../shared/api/client";
import {setLocale} from "../shared/i18n/locale";
import {importsApi} from "../shared/api/imports";
import {bankingApi} from "../shared/api/banking";

function resetScenario() {
  clearStoredPayloads(false);
  window.localStorage.clear();
  vi.unstubAllGlobals();
  vi.useRealTimers();
}

describe("API cache", () => {
  beforeEach(resetScenario);
  afterEach(resetScenario);

  it("does not display or cache a plan for a different month next to the requested calendar", async () => {
    const path = "/api/planning/?month=2026-07";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({period: {month: "2026-06", start: "2026-06-01"}}))
      .mockResolvedValueOnce(Response.json({period: {month: "2026-07", start: "2026-06-01"}})));
    await expect(planningApi.planning("2026-07")).rejects.toBeInstanceOf(TypeError);
    await expect(planningApi.planning("2026-07")).rejects.toBeInstanceOf(TypeError);
    expect(readCachedGet(path)).toBeNull();
  });

  it("rejects a broken or mismatched calendar before it replaces the visible month", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response("{"))
      .mockResolvedValueOnce(Response.json({month: "2026-06", days: []})));
    await expect(planningApi.calendar("2026-07")).rejects.toBeInstanceOf(TypeError);
    await expect(planningApi.calendar("2026-07")).rejects.toBeInstanceOf(TypeError);
  });

  it("invalidates cached financial reads on mutations and reuses/expires/invalidates screen prefetches", async () => {
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", JSON.stringify({payload: {cached: true}, cachedAt: "2026-07-13T10:00:00.000Z"}));
    window.localStorage.setItem("miscuentas.session.transactions.saved-views.v1", "criteria only");
    window.localStorage.setItem("unrelated", "keep");
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ok: true})));
    await settingsApi.categoryOrder([{id: 2, parent_id: null}]);
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
    expect(window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1")).toBe("criteria only");
    expect(window.localStorage.getItem("unrelated")).toBe("keep");

    resetScenario();
    const reusePath = "/api/statistics/?period=12&basis=analytics&prefetch-test=reuse";
    const reusePayload = {summary: {income: 123, net_expense: 45}, categories: [{id: 7}], monthly_series: [{month: "2026-08"}]};
    const reuseFetch = vi.fn().mockResolvedValue(Response.json(reusePayload));
    vi.stubGlobal("fetch", reuseFetch);
    await expect(request(reusePath, {prefetch: true})).resolves.toEqual(reusePayload);
    await expect(request(reusePath)).resolves.toEqual(reusePayload);
    expect(reuseFetch).toHaveBeenCalledTimes(1);

    resetScenario();
    vi.useFakeTimers();
    const expiryPath = "/api/transactions/?analytics=all&page=1&prefetch-test=expiry";
    const expiryFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({results: [{id: 1}]}), {status: 200}))
      .mockResolvedValueOnce(new Response(JSON.stringify({results: [{id: 2}]}), {status: 200}));
    vi.stubGlobal("fetch", expiryFetch);
    await request(expiryPath, {prefetch: true});
    vi.advanceTimersByTime(5_001);
    await expect(request(expiryPath)).resolves.toEqual({results: [{id: 2}]});
    expect(expiryFetch).toHaveBeenCalledTimes(2);

    resetScenario();
    const mutationPath = "/api/bank-review/?prefetch-test=mutation";
    const mutationFetch = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({rows: [{id: 1}]}), {status: 200}))
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true}), {status: 200}))
      .mockResolvedValueOnce(new Response(JSON.stringify({rows: [{id: 2}]}), {status: 200}));
    vi.stubGlobal("fetch", mutationFetch);
    await request(mutationPath, {prefetch: true});
    await settingsApi.categoryOrder([{id: 2, parent_id: null}]);
    await expect(request(mutationPath)).resolves.toEqual({rows: [{id: 2}]});
    expect(mutationFetch).toHaveBeenCalledTimes(3);
  });

  it.each(["/api/bank-review/", "/api/imports/42/rows/?page=1&status=pending"])(
    "rejects a cached review from before comparison support on a 503 (%s)", async (path) => {
      const key = "miscuentas.api." + path;
      const row = {status: "pending", possible_duplicate: true};
      const payload = path.includes("imports") ? {results: [row]} : {rows: [row]};
      window.localStorage.setItem(key, JSON.stringify({payload, cachedAt: new Date().toISOString(), schemaVersion: 1, endpointVersion: 1}));
      vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({}, {status: 503})));
      await expect(request(path)).rejects.toMatchObject({status: 503});
      clearStoredPayloads(false);
      expect(window.localStorage.getItem(key)).toBeNull();
    },
  );

  it("handles offline cache age, legacy invalidation, clearOfflineData, auth races, and logout cache clearing", async () => {
    const cachedAt = "2026-07-13T10:00:00.000Z";
    const payload = {csrf_token: "cached"};
    vi.useFakeTimers();
    vi.setSystemTime(new Date(cachedAt));
    savePayload("/api/bootstrap/",payload);
    vi.advanceTimersByTime(60*60*1000);
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    const listener = vi.fn();
    window.addEventListener("miscuentas:offline-cache", listener);
    expect((await bootstrapApi.bootstrap()).value).toEqual(payload);
    expect((listener.mock.calls[0][0] as CustomEvent).detail).toEqual({path: "/api/bootstrap/", cachedAt, stale: true});
    window.removeEventListener("miscuentas:offline-cache", listener);

    resetScenario();
    const legacyKey = "miscuentas.api./api/bootstrap/";
    window.localStorage.setItem(legacyKey, JSON.stringify({payload: {csrf_token: "legacy"}, cachedAt: new Date().toISOString()}));
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("offline")));
    await expect(bootstrapApi.bootstrap()).rejects.toThrow("offline");
    clearStoredPayloads(false);
    expect(window.localStorage.getItem(legacyKey)).toBeNull();

    resetScenario();
    const remove = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", {keys: vi.fn().mockResolvedValue(["mis-cuentas-shell-v1", "other-app-v1"]), delete: remove});
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "cached");
    window.localStorage.setItem("miscuentas.session.transactions.saved-views.v1", "criteria only");
    sessionStorage.setItem("mis-cuentas:category-rule-draft", "pending suggestion");
    sessionStorage.setItem("mis-cuentas:settings:category-rule-drafts", "private description");
    window.localStorage.setItem("app.desktop-rail.collapsed", "true");
    const preferences = JSON.stringify({version: 1, theme: "basalt", privacyMode: true});
    window.localStorage.setItem("app.preferences.v1", preferences);
    await clearOfflineData();
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
    expect(window.localStorage.getItem("miscuentas.session.transactions.saved-views.v1")).toBeNull();
    expect(sessionStorage.getItem("mis-cuentas:category-rule-draft")).toBeNull();
    expect(sessionStorage.getItem("mis-cuentas:settings:category-rule-drafts")).toBeNull();
    expect(window.localStorage.getItem("app.desktop-rail.collapsed")).toBe("true");
    expect(window.localStorage.getItem("app.preferences.v1")).toBe(preferences);
    expect(remove).toHaveBeenCalledWith("mis-cuentas-shell-v1");
    expect(remove).not.toHaveBeenCalledWith("other-app-v1");

    resetScenario();
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", JSON.stringify({payload: {csrf_token: "cached"}, cachedAt: "2026-07-13T10:00:00.000Z"}));
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({error: "Acceso denegado."}, {status: 403})));
    await expect(bootstrapApi.bootstrap()).rejects.toMatchObject({status: 403, message: "Acceso denegado."});

    resetScenario();
    let finishStaleRead: ((response: Response) => void) | undefined;
    const stalePath = "/api/bootstrap/?stale-auth-race=1";
    const raceFetch = vi.fn((path: string) => {
      if (path === stalePath) return new Promise<Response>((resolve) => { finishStaleRead = resolve; });
      return Promise.resolve(Response.json({ok: true}));
    });
    vi.stubGlobal("fetch", raceFetch);
    const invalidated = vi.fn();
    window.addEventListener(AUTH_INVALIDATED_EVENT, invalidated);
    const staleRead = request(stalePath, {cache: "no-store"}).catch((error: unknown) => error);
    await request("/api/auth/login/", {method: "POST", body: "{}"});
    window.localStorage.setItem("miscuentas.api./api/bootstrap/", "new session cache");
    finishStaleRead?.(Response.json({error: "expired"}, {status: 401}));
    await staleRead;
    expect(invalidated).not.toHaveBeenCalled();
    expect(window.localStorage.getItem("miscuentas.api./api/bootstrap/")).toBe("new session cache");
    window.removeEventListener(AUTH_INVALIDATED_EVENT, invalidated);

    resetScenario();
    const txKey = "miscuentas.api./api/transactions/";
    let resolveTransactions: ((response: Response) => void) | undefined;
    const expiryFetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => { resolveTransactions = resolve; }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ok: true}), {status: 200, headers: {"Content-Type": "application/json"}}));
    vi.stubGlobal("fetch", expiryFetch);
    const expiry = vi.fn();
    window.addEventListener("miscuentas:auth-invalidated", expiry);
    const pending = request<{results: unknown[]}>("/api/transactions/").catch((error: unknown) => error);
    await request("/api/auth/logout/", {method: "POST", body: JSON.stringify({})});
    resolveTransactions?.(new Response(JSON.stringify({results: [{id: 1}]}), {status: 200, headers: {"Content-Type": "application/json"}}));
    await expect(pending).resolves.toMatchObject({name: "AbortError"});
    expect(window.localStorage.getItem(txKey)).toBeNull();
    expiryFetch.mockResolvedValueOnce(new Response(JSON.stringify({error: "Sesión caducada."}), {status: 401, headers: {"Content-Type": "application/json"}}));
    await expect(request("/api/transactions/")).rejects.toMatchObject({status: 401});
    expect(window.localStorage.getItem(txKey)).toBeNull();
    expect(expiry).toHaveBeenCalledTimes(1);
    window.removeEventListener("miscuentas:auth-invalidated", expiry);
  });

  it.each([[62, 62], [61, 63], [999, 63]])("warms the batch selected by the CSV review link (%s)", async (requested, selected) => {
    await clearOfflineData();
    const batches = [{id: 61, pending_count: 0}, {id: 63, pending_count: 4}, {id: 62, pending_count: 2}];
    const fetch = vi.fn(async (_url: string) => Response.json({batches}));
    vi.stubGlobal("fetch", fetch);
    await prefetchDatabaseScreen("review", new URLSearchParams({focus: "csv-review", batch: String(requested)}));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/imports/", "/api/bank-review/", "/api/imports/" + selected + "/rows/?page=1&status=pending",
    ]);
    await importsApi.importRows(selected, new URLSearchParams("page=1&status=pending"));
    expect(fetch).toHaveBeenCalledTimes(3);
    await clearOfflineData();
  });

  it.each(["apply", "undo"] as const)("discards warm bank and CSV categories when a rule %s is uncertain", async (action) => {
    await clearOfflineData();
    let changed = false;
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "POST") {
        changed = true;
        if (action === "undo") throw new TypeError("response lost");
        return Response.json({error: "changed"}, {status: 409});
      }
      if (changed) return Response.json({error: "offline"}, {status: 503});
      return Response.json({batches: [{id: 42, pending_count: 1}], rows: [{category: 5}], results: [{category: 5}]});
    });
    vi.stubGlobal("fetch", fetch);
    await prefetchDatabaseScreen("review");
    const csvRows = () => importsApi.importRows(42, new URLSearchParams("page=1&status=pending"));
    await reviewApi.bankReview();
    await csvRows();
    expect(fetch).toHaveBeenCalledTimes(3);
    const write = action === "undo" ? settingsApi.undoCategoryRule(8, 24)
      : reviewApi.applyReviewRule(8, [{source: "bank", id: 1, version: "c".repeat(64)}, {source: "csv", id: 1, version: "e".repeat(64)}]);
    await expect(write).rejects.toThrow(action === "undo" ? "response lost" : "changed");
    await expect(reviewApi.bankReview()).rejects.toMatchObject({status: 503});
    await expect(csvRows()).rejects.toMatchObject({status: 503});
    expect(fetch).toHaveBeenCalledTimes(6);
  });

  it("does not publish a queue read between overlapping category writes or in another session", async () => {
    const approvals: Array<(response: Response) => void> = [];
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => approvals.push(resolve)));
    const write = () => settingsApi.undoCategoryMerge(3);
    const accept = () => approvals.shift()!(Response.json({ok: true, partial: false}));
    const read = vi.fn(async () => "updated");
    const first = write();
    const followUp = afterPendingInvalidations(read);
    const second = write();
    accept();
    await first;
    // Let the first write's settled handlers run while the second response is still withheld.
    await Promise.resolve();
    expect(read).not.toHaveBeenCalled();
    accept();
    await second;
    expect(await followUp).toBe("updated");
    expect(read).toHaveBeenCalledOnce();

    const oldWrite = write();
    const oldQueue = afterPendingInvalidations(read);
    await clearSession();
    await afterPendingInvalidations(read);
    expect(read).toHaveBeenCalledTimes(2);
    accept();
    await oldWrite;
    await expect(oldQueue).rejects.toMatchObject({name: "AbortError"});
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("uses the same GETs when warming and visiting all three database views", async () => {
    const fetchMock = vi.fn(async () => Response.json({batches: [{id: 42}]}));
    vi.stubGlobal("fetch", fetchMock);
    window.history.replaceState({}, "", "/");
    await Promise.all([prefetchDatabaseScreen("transactions"), prefetchDatabaseScreen("review"), prefetchDatabaseScreen("statistics")]);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await bootstrapApi.options();
    await transactionsApi.transactions(new URLSearchParams("analytics=all&page=1"), {signal: new AbortController().signal});
    await statisticsApi.statistics(new URLSearchParams("period=12&basis=analytics"));
    await reviewApi.bankReview();
    await importsApi.imports();
    await importsApi.importRows(42, new URLSearchParams("page=1&status=pending"));
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await clearOfflineData();
  });

  it.each(["network", "503"])("never promotes the offline copy to a successful prefetch (%s)", async (failure) => {
    const path = "/api/transactions/?q=warm-" + failure;
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({version: 1}));
    const fail = () => failure === "503"
      ? fetch.mockResolvedValueOnce(Response.json({}, {status: 503}))
      : fetch.mockRejectedValueOnce(new TypeError("offline"));
    const offline = vi.fn();
    vi.stubGlobal("fetch", fetch);
    window.addEventListener("miscuentas:offline-cache", offline);
    try {
      await request(path);
      fail();
      await expect(request(path, {prefetch: true})).rejects.toThrow();
      expect(offline).not.toHaveBeenCalled();
      fail();
      const warm = request(path, {prefetch: true});
      const visit = request(path);
      const other = request(path);
      await expect(warm).rejects.toThrow();
      await expect(Promise.all([visit, other])).resolves.toEqual([{version: 1}, {version: 1}]);
      expect(offline).toHaveBeenCalledOnce();
      fetch.mockResolvedValueOnce(Response.json({version: 2}));
      await expect(request(path)).resolves.toEqual({version: 2});
      expect(fetch).toHaveBeenCalledTimes(4);
    } finally {
      window.removeEventListener("miscuentas:offline-cache", offline);
    }
  });

  it("warms the ledger without inheriting summary dates or a settings category", async () => {
    await clearOfflineData();
    const fetch = vi.fn(async (_url: string) => Response.json({results: []}));
    vi.stubGlobal("fetch", fetch);
    try {
      window.history.replaceState({}, "", "/?period=12&date_from=2025-11-01&month=2026-03");
      await prefetchDatabaseScreen("transactions");
      window.history.replaceState({}, "", "/?tab=settings&category=2");
      await prefetchDatabaseScreen("transactions");
      expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/options/", "/api/transactions/?analytics=all&page=1"]);
    } finally {
      window.history.replaceState({}, "", "/");
      await clearOfflineData();
    }
  });

  it("requests the extended account and review data on the original cache paths", async () => {
    await clearOfflineData();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({results: []}));
    vi.stubGlobal("fetch", fetch);
    await bootstrapApi.bootstrap();
    await accountsApi.accountDetail(1);
    await reviewApi.bankReview({prefetch: true});
    await reviewApi.bankReview();
    await importsApi.importRows(42, new URLSearchParams("page=2&status=pending"));
    expect(fetch.mock.calls.map(([url, init]) => [url, new Headers(init.headers).get("Prefer")])).toEqual([
      ["/api/bootstrap/", 'include="overview"'],
      ["/api/accounts/1/", 'include="actions"'],
      ["/api/bank-review/", 'include="review"'],
      ["/api/imports/42/rows/?page=2&status=pending", 'include="review"'],
    ]);
    await clearOfflineData();
  });

  it("shares the exact filtered ledger and custom report URLs with their screens", async () => {
    await clearOfflineData();
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({results: []}));
    vi.stubGlobal("fetch", fetch);
    const ledger = new URLSearchParams({tab: "transactions", page: "3", analytics: "excluded", exact_description: "Té & café"});
    const report = new URLSearchParams({tab: "statistics", date_to: "2026-04-30", date_from: "2026-04-01", basis: "all", period: "custom"});
    await prefetchDatabaseScreen("transactions", ledger);
    await prefetchDatabaseScreen("statistics", report);
    expect(fetch).toHaveBeenCalledTimes(3);
    await bootstrapApi.options();
    await transactionsApi.transactions(new URLSearchParams({description: "Té & café", analytics: "excluded", page: "3"}));
    await statisticsApi.statistics(new URLSearchParams("period=custom&basis=all&date_from=2026-04-01&date_to=2026-04-30"));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/options/", "/api/transactions/?description=T%C3%A9+%26+caf%C3%A9&analytics=excluded&page=3",
      "/api/statistics/?period=custom&basis=all&date_from=2026-04-01&date_to=2026-04-30",
    ]);
    expect(fetch.mock.calls.map(([, init]) => new Headers(init.headers).get("Prefer")))
      .toEqual([null, 'include="actions"', 'include="income_categories"']);
    await clearOfflineData();
  });

  it("skips invalid custom reports in the warm-up path too", async () => {
    const fetch = vi.fn(async () => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    window.history.replaceState({}, "", "/?tab=statistics&period=custom&date_from=2026-02-29&date_to=2026-07-13");
    await prefetchDatabaseScreen("statistics");
    expect(fetch).not.toHaveBeenCalled();
    window.history.replaceState({}, "", "/");
  });

  it("retains financial reads across searches and read-only previews, but invalidates even a zero-create prepare", async () => {
    const path = "/api/statistics/?period=3&basis=all";
    const fetchMock = vi.fn(async (url: string) => Response.json(url === "/api/categories/merge-preview/" ? {impact_version: "a".repeat(64)} : {created: 0}));
    vi.stubGlobal("fetch", fetchMock);
    await request(path, {prefetch: true});
    await request("/api/search/", {method: "POST", body: "{}"});
    await settingsApi.previewDeactivateCategory(2);
    await settingsApi.previewCategoryMerge([2], 3);
    await request(path);
    expect(fetchMock).toHaveBeenCalledTimes(4);
    expect(localStorage.getItem("miscuentas.api." + path)).toBeNull();
    expect(readCachedGet(path)).not.toBeNull();
    await planningApi.prepare("2026-09");
    expect(readCachedGet(path)).toBeNull();
    await request(path);
    expect(fetchMock).toHaveBeenCalledTimes(6);
    await settingsApi.previewCategoryRule(2);
    expect(readCachedGet(path)).toBeNull();
  });

  it("preserves offline rows when an automatic bank check starts nothing and clears them when it starts a sync", async () => {
    const path = "/api/imports/2/rows/?page=1&status=pending";
    const rows = {results: [{id: 2}]};
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json(rows))
      .mockResolvedValueOnce(Response.json({ok: true, started: 0, connection_ids: []}))
      .mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce(Response.json({ok: true, started: 1, connection_ids: [1]}, {status: 202})));
    await request(path);
    await bankingApi.autoSyncBanks();
    await expect(request(path)).resolves.toEqual(rows);
    await bankingApi.autoSyncBanks();
    expect(readCachedGet(path)).toBeNull();
  });

  it("shares a pending GET, but never lets an older response replace a forced refresh", async () => {
    const path = "/api/transactions/?q=doble";
    let resolve!: (response: Response) => void;
    const fetchMock = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((done) => {resolve = done;}))
      .mockResolvedValueOnce(Response.json({version: 2}));
    vi.stubGlobal("fetch", fetchMock);
    const first = request(path);
    const second = request(path, {prefetch: true});
    expect(fetchMock).toHaveBeenCalledOnce();
    await expect(request(path, {cache: "reload"})).resolves.toEqual({version: 2});
    resolve(Response.json({version: 1}));
    await expect(Promise.all([first, second])).resolves.toEqual([{version: 2}, {version: 2}]);
    expect(readCachedGet(path)!.payload).toEqual({version: 2});
  });

  it("shares the replacement transport, even when the caller that forced it leaves", async () => {
    const path = "/api/statistics/?period=6&basis=all";
    const controllers = [new AbortController(), new AbortController()];
    let finish!: (response: Response) => void;
    const fetch = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>((resolve) => { finish = resolve; }));
    vi.stubGlobal("fetch", fetch);
    const visit = request(path, {signal: controllers[0].signal});
    const old = finish;
    const reload = request(path, {cache: "reload", signal: controllers[1].signal});
    const sameReload = request(path, {cache: "reload"});
    const preload = request(path, {prefetch: true});
    controllers[1].abort();
    await expect(reload).rejects.toMatchObject({name: "AbortError"});
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(fetch.mock.calls[1][1].signal?.aborted).toBe(false);
    finish(Response.json({version: 2}));
    await expect(Promise.all([visit, sameReload, preload])).resolves.toEqual(Array(3).fill({version: 2}));
    old(Response.json({}, {status: 401}));
    await expect(request(path)).resolves.toEqual({version: 2});
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("revalidates in-flight options for a manual refresh while allowing the active visit to fall back", async () => {
    const path = "/api/options/";
    await clearOfflineData();
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({version: 1}))
      .mockReturnValueOnce(new Promise<Response>((resolve) => { finish = resolve; }))
      .mockResolvedValueOnce(Response.json({}, {status: 503}));
    vi.stubGlobal("fetch", fetch);
    await request(path);
    const prefetch = request(path, {prefetch: true});
    const visit = request(path, {cache: "no-cache"});
    const other = request(path, {cache: "no-cache"});
    finish(Response.json({version: "superseded"}));
    const results = await Promise.allSettled([prefetch, visit, other]);
    expect(results).toMatchObject([
      {status: "rejected", reason: {status: 503}},
      {status: "fulfilled", value: {version: 1}},
      {status: "fulfilled", value: {version: 1}},
    ]);
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("recognizes read-only POST routes with query strings while preserving CSRF handling", async () => {
    const path = "/api/statistics/?period=3&basis=analytics";
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => Response.json({ok: true}));
    vi.stubGlobal("fetch", fetch);
    await request(path, {prefetch: true});
    await request("/api/search/?lang=es", {method: "POST", body: "{}"});
    await request("/api/categories/2/preview-deactivate/?detail=1", {method: "POST"});
    await request("/api/categories/merge-preview/?detail=1", {method: "POST"});
    await request(path);
    expect(fetch).toHaveBeenCalledTimes(4);
    for (const [, init] of fetch.mock.calls.slice(1)) expect(new Headers(init.headers).has("X-CSRFToken")).toBe(true);
    await clearOfflineData();
  });

  it("keeps a no-store read independent of the shared request for the same URL", async () => {
    const path = "/api/transactions/?q=aislada";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({version: "private"}))
      .mockResolvedValueOnce(Response.json({version: "extra"}));
    vi.stubGlobal("fetch", fetch);
    const preload = request(path, {prefetch: true});
    await expect(request(path, {cache: "no-store"})).resolves.toEqual({version: "private"});
    expect(readCachedGet(path)).toBeNull();
    expect(localStorage.getItem("miscuentas.api." + path)).toBeNull();
    const visit = request(path);
    finish(Response.json({version: "shared"}));
    await expect(Promise.all([preload, visit])).resolves.toEqual(Array(2).fill({version: "shared"}));
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(readCachedGet(path)!.payload).toEqual({version: "shared"});
  });

  it("does not use a saved copy for a transport abort without a caller signal", async () => {
    const path = "/api/transactions/?q=abort";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({version: 1}))
      .mockRejectedValueOnce(new DOMException("cancelled", "AbortError")));
    await request(path);
    await expect(request(path)).rejects.toMatchObject({name: "AbortError"});
  });

  it("rejects a failed forced read while ordinary visitors share one offline notice", async () => {
    const path = "/api/transactions/?q=revalidate";
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({version: 1}))
      .mockResolvedValueOnce(Response.json({}, {status: 503}));
    vi.stubGlobal("fetch", fetch);
    const offline = vi.fn();
    window.addEventListener("miscuentas:offline-cache", offline);
    try {
      await request(path);
      const results = await Promise.allSettled([
        request(path, {cache: "reload"}), request(path), request(path), request(path, {prefetch: true}),
      ]);
      expect(results).toMatchObject([
        {status: "rejected", reason: {status: 503}},
        {status: "fulfilled", value: {version: 1}},
        {status: "fulfilled", value: {version: 1}},
        {status: "rejected", reason: {status: 503}},
      ]);
      expect(fetch).toHaveBeenCalledTimes(2);
      expect(offline).toHaveBeenCalledOnce();
      expect(offline.mock.calls[0][0].detail).toMatchObject({path, reason: "server_error"});
    } finally {
      window.removeEventListener("miscuentas:offline-cache", offline);
    }
  });

  it.each([{}, {prefetch: true}, {cache: "reload"}] as const)("never revives a forbidden response from an earlier offline copy (%j)", async (options) => {
    const path = "/api/options/";
    await clearOfflineData();
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({version: 1}))
      .mockResolvedValueOnce(Response.json({}, {status: 403}))
      .mockRejectedValueOnce(new TypeError("offline"));
    vi.stubGlobal("fetch", fetch);
    await request(path);
    await expect(request(path, options)).rejects.toMatchObject({status: 403});
    await expect(request(path)).rejects.toThrow("offline");
  });

  it.each([false, true])("renews a live read across a write, with one result even if another view joins (%s)", async (join) => {
    const path = "/api/transactions/?q=pendiente";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({created: 0}))
      .mockResolvedValueOnce(Response.json({version: 2}));
    vi.stubGlobal("fetch", fetch);
    const visit = request(path, {signal: new AbortController().signal});
    await planningApi.prepare("2026-07");
    const other = join ? request(path) : visit;
    finish(Response.json({version: 1}));
    await expect(Promise.all([visit, other])).resolves.toEqual([{version: 2}, {version: 2}]);
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, "/api/planning/prepare/", path]);
    expect(readCachedGet(path)!.payload).toEqual({version: 2});
  });

  it("never reports a superseded server failure if a write already invalidated that read", async () => {
    const path = "/api/statistics/?period=6&basis=analytics";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({created: 0}))
      .mockResolvedValueOnce(Response.json({version: 2}));
    vi.stubGlobal("fetch", fetch);
    const visit = request(path);
    await planningApi.prepare("2026-07");
    finish(Response.json({}, {status: 503}));
    await expect(visit).resolves.toEqual({version: 2});
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([path, "/api/planning/prepare/", path]);
  });

  it("does not revalidate a cancelled visit on behalf of a speculative consumer after a write", async () => {
    const path = "/api/transactions/?q=preparada";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({created: 0}));
    vi.stubGlobal("fetch", fetch);
    const controller = new AbortController();
    const visit = request(path, {signal: controller.signal}).catch((error) => error);
    const prefetch = request(path, {prefetch: true}).catch((error) => error);
    controller.abort();
    await planningApi.prepare("2026-07");
    finish(Response.json({version: 1}));
    await expect(Promise.all([visit, prefetch])).resolves.toMatchObject([{name: "AbortError"}, {name: "AbortError"}]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(readCachedGet(path)).toBeNull();
  });

  it("does not read a previous session if the browser refused to remove local data", async () => {
    const path = "/api/options/";
    await clearOfflineData();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({version: 1}))
      .mockRejectedValueOnce(new TypeError("offline")));
    await request(path);
    const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new DOMException("unavailable", "SecurityError");
    });
    try {
      await expect(clearOfflineData()).resolves.toBe(false);
      await expect(request(path)).rejects.toThrow("offline");
    } finally {
      remove.mockRestore();
      await clearOfflineData();
    }
  });

  it("keeps plan cache guards private to each call even during concurrent reloads", async () => {
    const path = "/api/planning/?month=2026-04";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({version: 2}))
      .mockResolvedValueOnce(Response.json({version: 3}));
    vi.stubGlobal("fetch", fetch);
    const older = request(path, {cache: "reload"}, () => true);
    await expect(request(path, {cache: "reload"}, () => true)).resolves.toEqual({version: 2});
    finish(Response.json({version: 1}));
    await older;
    await expect(request(path, {cache: "reload"}, () => false)).resolves.toEqual({version: 3});
    expect(readCachedGet(path)!.payload).toEqual({version: 2});
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("keeps an accepted plan when a concurrent caller abandons its own result", async () => {
    const path = "/api/planning/?month=2026-03";
    let finish!: (response: Response) => void;
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({version: 2})));
    const saved = request(path, {cache: "reload"}, () => true);
    await expect(request(path, {cache: "reload"}, () => false)).resolves.toEqual({version: 2});
    finish(Response.json({version: 1}));
    await saved;
    expect(readCachedGet(path)).toMatchObject({payload: {version: 1}});
  });

  it("keeps visits and private plan reads independent even when an offline fallback is needed", async () => {
    const path = "/api/planning/?month=2026-05";
    let fail!: (reason: Error) => void;
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({version: 1}))
      .mockReturnValueOnce(new Promise<Response>((_, reject) => {fail = reject;}))
      .mockResolvedValueOnce(Response.json({version: 2}));
    vi.stubGlobal("fetch", fetch);
    await request(path);
    const visiting = request(path);
    await request(path, {}, () => false);
    fail(new TypeError("sin conexión"));
    await expect(visiting).resolves.toEqual({version: 1});
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("does not mistake cancellation for being offline or reuse an abandoned request", async () => {
    const path = "/api/transactions/?q=vuelta";
    const controller = new AbortController();
    const offline = vi.fn();
    window.addEventListener("miscuentas:offline-cache", offline);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(Response.json({version: 1}))
      .mockImplementationOnce(() => new Promise((_, reject) => {
        controller.signal.addEventListener("abort", () => reject(controller.signal.reason));
      }))
      .mockResolvedValueOnce(Response.json({version: 3})));
    try {
      await request(path);
      const abandoned = request(path, {signal: controller.signal});
      controller.abort();
      const latest = request(path);
      await expect(abandoned).rejects.toMatchObject({name: "AbortError"});
      await expect(latest).resolves.toEqual({version: 3});
      expect(offline).not.toHaveBeenCalled();
      expect(readCachedGet(path)!.payload).toEqual({version: 3});
    } finally {
      window.removeEventListener("miscuentas:offline-cache", offline);
    }
  });

  it("shares one live request across independent readers and aborts the transport only when the last one leaves", async () => {
    const path = "/api/statistics/?period=3&basis=all&shared=1";
    let resolve!: (response: Response) => void;
    const fetch = vi.fn((_path: string, _init: RequestInit) => new Promise<Response>((done) => {resolve = done;}));
    vi.stubGlobal("fetch", fetch);
    const first = new AbortController();
    const second = new AbortController();
    const abandoned = request(path, {signal: first.signal});
    const live = request(path, {signal: second.signal});
    expect(fetch).toHaveBeenCalledOnce();
    first.abort();
    await expect(abandoned).rejects.toMatchObject({name: "AbortError"});
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
    resolve(Response.json({version: 2}));
    await expect(live).resolves.toEqual({version: 2});
    const cancelled = request(path, {signal: second.signal});
    second.abort();
    await expect(cancelled).rejects.toMatchObject({name: "AbortError"});
    expect(fetch.mock.calls[1][1].signal?.aborted).toBe(true);
    resolve(Response.json({version: 3}));
    // Let the late response body and its continuations settle before inspecting the cache.
    await new Promise((done) => window.setTimeout(done, 0));
    expect(readCachedGet(path)!.payload).toEqual({version: 2});
  });

  it("lets a view leave an active prefetch without cancelling the other consumer", async () => {
    const path = "/api/transactions/?q=compartida";
    const controller = new AbortController();
    let finish!: (response: Response) => void;
    const fetch = vi.fn(() => new Promise<Response>((resolve) => {finish = resolve;}));
    vi.stubGlobal("fetch", fetch);
    const warm = request(path, {prefetch: true});
    const view = request(path, {signal: controller.signal});
    controller.abort();
    finish(Response.json({version: 1}));
    await expect(view).rejects.toMatchObject({name: "AbortError"});
    await expect(warm).resolves.toEqual({version: 1});
    await expect(request(path)).resolves.toEqual({version: 1});
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each([false, true])("stops warming old import rows at sign-out, including after an intervening write (%s)", async (mutate) => {
    let finish!: (response: Response) => void;
    const fetch = vi.fn((path: string) => path === "/api/imports/"
      ? new Promise<Response>((resolve) => {finish = resolve;})
      : Promise.resolve(Response.json({})));
    vi.stubGlobal("fetch", fetch);
    const warm = prefetchDatabaseScreen("review").catch((error: unknown) => error);
    if (mutate) await planningApi.prepare("2026-04");
    await request("/api/auth/logout/", {method: "POST"});
    finish(Response.json({batches: [{id: 42}]}));
    await warm;
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/imports/", "/api/bank-review/", ...(mutate ? ["/api/planning/prepare/"] : []), "/api/auth/logout/",
    ]);
    expect(Object.keys(localStorage).filter((key) => key.startsWith("miscuentas.api."))).toEqual([]);
  });

  it.each(["default", "reload", "no-store"] as const)("cancels every living reader on session end (%s)", async (cache) => {
    const path = "/api/transactions/?q=previous";
    let resolve!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((done) => {resolve = done;}))
      .mockResolvedValueOnce(Response.json({ok: true}))
      .mockResolvedValueOnce(Response.json({user: "after"}));
    vi.stubGlobal("fetch", fetch);
    const previous = request(path, {cache}).catch((error: unknown) => error);
    await request("/api/auth/logout/", {method: "POST"});
    await expect(request(path)).resolves.toEqual({user: "after"});
    resolve(Response.json({user: "before"}));
    await expect(previous).resolves.toMatchObject({name: "AbortError"});
    expect(fetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(readCachedGet(path)!.payload).toEqual({user: "after"});
  });

  it("renews a mounted read without depending on the obsolete response finishing", async () => {
    const path = "/api/transactions/?q=slow";
    let finish!: (response: Response) => void;
    const fetch = vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({created: 1}))
      .mockResolvedValueOnce(Response.json({version: 2}));
    vi.stubGlobal("fetch", fetch);
    const visit = request(path);
    await planningApi.prepare("2026-07");
    // A new task leaves time for the writer to cancel its own readers first.
    await new Promise((resolve) => window.setTimeout(resolve, 0));
    const aborted = fetch.mock.calls[0][1].signal.aborted;
    const started = fetch.mock.calls.length;
    finish(Response.json({version: 1}));
    await expect(visit).resolves.toEqual({version: 2});
    expect(started).toBe(3);
    expect(aborted).toBe(true);
  });

  it("does not deliver a warm result if the session changed before its continuation", async () => {
    const path = "/api/transactions/?q=warm";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({version: 1})));
    await request(path, {prefetch: true});
    const previous = request(path).catch((error: unknown) => error);
    await clearSession();
    await expect(previous).resolves.toMatchObject({name: "AbortError"});
  });

  it("cancels both an isolated plan and an unrelated visit even if their transports never settle", async () => {
    const fetch = vi.fn(() => new Promise<Response>(() => {}));
    vi.stubGlobal("fetch", fetch);
    const plan = "/api/planning/?month=2026-07";
    const results = Promise.allSettled([
      request(plan, {cache: "reload"}, () => false),
      request(plan, {cache: "reload"}, () => true),
      request("/api/account-choices/"),
    ]);
    await clearSession();
    await expect(results).resolves.toMatchObject(Array(3).fill({status: "rejected", reason: {name: "AbortError"}}));
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("isolates late mutations from the next session", async () => {
    let finish!: (response: Response) => void;
    const path = "/api/bootstrap/?session=current";
    vi.stubGlobal("fetch", vi.fn()
      .mockReturnValueOnce(new Promise<Response>((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(Response.json({ok: true}))
      .mockResolvedValueOnce(Response.json({version: 2})));
    const previous = planningApi.prepare("2026-04");
    await request("/api/auth/login/", {method: "POST"});
    await request(path);
    finish(Response.json({created: 0}));
    await previous;
    expect(readCachedGet(path)!.payload).toEqual({version: 2});
  });

  it("preserves bank/CSV review routes, uncached transfer options, and no-store liquidity retries", async () => {
    let fetchMock = vi.fn().mockResolvedValue(Response.json({ok: true}));
    vi.stubGlobal("fetch", fetchMock);
    await reviewApi.bankReviewAction(41, "transfer", {candidate_type: "bank_row", candidate_id: 42, confirm_fee: false});
    await reviewApi.bankReviewAction(41, "force", {category: 2, refund_for: "", remember_category: false});
    await reviewApi.bankReviewBulk({action: "skip", rows: [41]});
    await importsApi.importRowAction(71, {action: "confirm", input: {category: "2", new_category: "", new_subcategory: ""}});
    await importsApi.importBulk(61, {action: "skip", rows: [71]});
    expect(fetchMock.mock.calls.map(([path]) => path)).toEqual([
      "/api/bank-review/41/transfer/",
      "/api/bank-review/41/force/",
      "/api/bank-review/bulk/",
      "/api/import-rows/71/confirm/",
      "/api/imports/61/bulk/",
    ]);
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse((init as RequestInit).body as string))).toEqual([
      {candidate_type: "bank_row", candidate_id: 42, confirm_fee: false},
      {category: 2, refund_for: "", remember_category: false},
      {action: "skip", rows: [41]},
      {category: "2", new_category: "", new_subcategory: ""},
      {action: "skip", rows: [71]},
    ]);

    resetScenario();
    fetchMock = vi.fn().mockResolvedValue(Response.json({ok: true, candidates: []}));
    vi.stubGlobal("fetch", fetchMock);
    await reviewApi.bankTransferOptions(41);
    expect(fetchMock.mock.calls[0][0]).toBe("/api/bank-review/41/transfer-options/");
    expect((fetchMock.mock.calls[0][1] as RequestInit).cache).toBe("no-store");

    resetScenario();
    const dateFrom = "2026-09-08";
    const dateTo = "2026-10-07";
    const path = `/api/planning/liquidity/?account=1&date_from=${dateFrom}&date_to=${dateTo}`;
    const key = `miscuentas.api.${path}`;
    const staleRaw = JSON.stringify({payload: {minimum_balance: 999_999.99}, cachedAt: "2026-09-08T10:00:00.000Z", schemaVersion: 1, endpointVersion: 1});
    window.localStorage.setItem(key, staleRaw);
    fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({error: "Fallo simulado de la previsión."}, {status: 503}))
      .mockResolvedValueOnce(Response.json({status: "known", minimum_balance: 10}));
    vi.stubGlobal("fetch", fetchMock);
    await expect(planningApi.liquidity(1, dateFrom, dateTo)).rejects.toMatchObject({status: 503});
    expect(fetchMock.mock.calls[0][0]).toBe(path);
    expect((fetchMock.mock.calls[0][1] as RequestInit).cache).toBe("no-store");
    expect(window.localStorage.getItem(key)).toBe(staleRaw);
    await expect(planningApi.liquidity(1, dateFrom, dateTo)).resolves.toMatchObject({status: "known", minimum_balance: 10});
    expect(fetchMock.mock.calls[1][0]).toBe(path);
    expect((fetchMock.mock.calls[1][1] as RequestInit).cache).toBe("no-store");
    expect(window.localStorage.getItem(key)).toBe(staleRaw);
  });

  it("keeps session alive on passkey management/start mutations and failed passkey login, while clearing on passkey login finish", async () => {
    const invalidated = vi.fn();
    window.addEventListener(AUTH_INVALIDATED_EVENT, invalidated);
    try {
      const sessionKey = "miscuentas.session.transactions.saved-views.v1";
      window.localStorage.setItem(sessionKey, "saved view");
      savePayload("/api/bootstrap/", {csrf_token: "warm"});
      const beforeSession = sessionLifetime();

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({challenge_id: "c1", publicKey: {challenge: "abc"}}))
        .mockResolvedValueOnce(Response.json({ok: true}))
        .mockResolvedValueOnce(Response.json({ok: true}))
        .mockResolvedValueOnce(Response.json({challenge_id: "c2", publicKey: {challenge: "def"}})));

      await settingsApi.passkeyRegisterStart({name: "MacBook", password: "secret"});
      expect(beforeSession.aborted).toBe(false);
      expect(window.localStorage.getItem(sessionKey)).toBe("saved view");
      expect(readCachedGet("/api/bootstrap/")?.payload).toEqual({csrf_token: "warm"});

      await settingsApi.passkeyRegisterFinish({
        challenge_id: "c1",
        credential: {id: "k1", rawId: "k1", type: "public-key", response: {clientDataJSON: "a", attestationObject: "b"}, clientExtensionResults: {}},
      });
      expect(beforeSession.aborted).toBe(false);
      expect(window.localStorage.getItem(sessionKey)).toBe("saved view");

      await settingsApi.deletePasskey({id: 1, password: "secret"});
      expect(beforeSession.aborted).toBe(false);
      expect(window.localStorage.getItem(sessionKey)).toBe("saved view");

      await request("/api/auth/passkeys/login/", {method: "POST", body: JSON.stringify({action: "start", username: "operator"})});
      expect(beforeSession.aborted).toBe(false);
      expect(window.localStorage.getItem(sessionKey)).toBe("saved view");

      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({code: "passkey_failed"}, {status: 401}))
        .mockResolvedValueOnce(Response.json({code: "passkey_password"}, {status: 401})));

      await expect(request("/api/auth/passkeys/login/", {method: "POST", body: JSON.stringify({action: "finish", challenge_id: "c2", credential: {}})}))
        .rejects.toMatchObject({status: 401, code: "passkey_failed"});
      await expect(settingsApi.passkeyRegisterStart({name: "MacBook", password: "wrong"}))
        .rejects.toMatchObject({status: 401, code: "passkey_password"});
      expect(invalidated).not.toHaveBeenCalled();
      expect(beforeSession.aborted).toBe(false);
      expect(window.localStorage.getItem(sessionKey)).toBe("saved view");

      setLocale("en", {persist: false});
      vi.stubGlobal("fetch", vi.fn()
        .mockResolvedValueOnce(Response.json({code: "passkey_unavailable"}, {status: 400}))
        .mockResolvedValueOnce(Response.json({code: "rate_limited"}, {status: 429})));
      await expect(request("/api/auth/passkeys/login/", {method: "POST", body: "{}"}))
        .rejects.toMatchObject({code: "passkey_unavailable", message: "Passkeys are not available on this installation."});
      await expect(request("/api/auth/passkeys/login/", {method: "POST", body: "{}"}))
        .rejects.toMatchObject({code: "rate_limited", message: "Too many attempts. Wait a moment and try again."});
      setLocale("es", {persist: false});

      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ok: true, authenticated: true, csrf_token: "new"})));
      await request("/api/auth/passkeys/login/", {method: "POST", body: JSON.stringify({action: "finish", challenge_id: "c2", credential: {}})});
      expect(beforeSession.aborted).toBe(true);
      expect(window.localStorage.getItem(sessionKey)).toBeNull();

      vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({error: "expired"}, {status: 401})));
      await expect(settingsApi.passkeys()).rejects.toMatchObject({status: 401});
      expect(invalidated).toHaveBeenCalledOnce();
    } finally {
      setLocale("es", {persist: false});
      window.removeEventListener(AUTH_INVALIDATED_EVENT, invalidated);
    }
  });
});
