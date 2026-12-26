import {act, cleanup, renderHook} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";

const sectionByIdMock = vi.hoisted(() => vi.fn());

vi.mock("../app/sections", async (importOriginal) => {
  const original = await importOriginal<typeof import("../app/sections")>();
  return {...original, sectionById: sectionByIdMock};
});

import {useAppNavigation} from "../app/hooks/useAppNavigation";
import {navigateRoute, navigationRouteKey} from "../shared/lib/navigation";
import {useTransactionFilters} from "../features/transactions/useTransactionFilters";

function resetScenario() {
  cleanup();
  vi.useRealTimers();
  window.history.replaceState({}, "", "/");
  sectionByIdMock.mockReset();
}

function renderTransactionFilters(source: "current" | "cached") {
  return renderHook(() => {
    const nav = useAppNavigation({ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn()});
    const routeKey = source === "cached" ? nav.cachedRoutes.transactions : nav.routeKey;
    return {...useTransactionFilters({routeKey, isActive: nav.activeTab === "transactions", categories: []}), nav};
  });
}

describe("navigation preloading", () => {
  beforeEach(resetScenario);
  afterEach(resetScenario);

  it("keeps a debounced query through local filter replacements, but restores explicit entries", async () => {
    vi.useFakeTimers();
    window.history.replaceState({}, "", "/?tab=transactions&q=uno");
    sectionByIdMock.mockReturnValue({});
    const {result} = renderTransactionFilters("current");
    act(() => result.current.changeFilter("query", "dos"));
    act(() => result.current.changeFilter("kind", "expense"));
    expect(result.current.query).toBe("dos");
    expect(result.current.filters.query).toBe("uno");
    await act(async () => vi.advanceTimersByTimeAsync(250));
    expect(result.current.filters).toMatchObject({query: "dos", kind: "expense"});
    expect(new URL(result.current.nav.routeKey).searchParams.get("q")).toBe("dos");
    act(() => result.current.nav.navigate("accounts"));
    act(() => result.current.nav.navigate("transactions"));
    expect(result.current.query).toBe("dos");
    expect(window.location.search).toContain("q=dos");
    act(() => result.current.changeFilter("query", "tres"));
    act(() => result.current.nav.navigate("transactions", {search: new URLSearchParams("q=dos&kind=expense")}));
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(result.current.query).toBe("dos");
    act(() => result.current.nav.navigate("transactions", {search: new URLSearchParams("page=1")}));
    expect(result.current.query).toBe("");
    expect(result.current.filters.kind).toBe("");
    expect(window.location.search).toContain("page=1");
  });

  it.each(["back", "replace"])("discards typing superseded by navigation even when the entry id is reused (%s)", async (mode) => {
    vi.useFakeTimers();
    sectionByIdMock.mockReturnValue({});
    window.history.replaceState({}, "", "/?tab=transactions&q=uno");
    const {result} = renderTransactionFilters("cached");
    act(() => result.current.changeFilter("query", "dos"));
    const first = {state: window.history.state, url: window.location.href};
    if (mode === "back") {
      act(() => result.current.nav.navigate("accounts"));
      act(() => {
        window.history.replaceState(first.state, "", first.url);
        window.dispatchEvent(new PopStateEvent("popstate", {state: first.state}));
      });
    } else {
      act(() => result.current.nav.navigate("transactions", {history: "replace", search: new URLSearchParams("q=paleta")}));
    }
    await act(async () => vi.advanceTimersByTimeAsync(300));
    const expected = mode === "back" ? "uno" : "paleta";
    expect(result.current.query).toBe(expected);
    expect(result.current.filters.query).toBe(expected);
    expect(new URL(window.location.href).searchParams.get("q")).toBe(expected);
  });

  it("uses the actual entry, including an empty one, when restoring history", async () => {
    sectionByIdMock.mockReturnValue({});
    window.history.replaceState({}, "", "/?tab=transactions");
    const {result} = renderTransactionFilters("current");
    const first = {state: window.history.state, url: window.location.href};
    act(() => result.current.nav.navigate("transactions", {search: new URLSearchParams("q=consulta&kind=expense&page=2")}));
    const second = {state: window.history.state, url: window.location.href};
    expect(result.current.filters.query).toBe("consulta");
    act(() => result.current.changeFilter("query", "otra búsqueda"));
    const restore = ({state, url}: typeof first) => act(() => {
      window.history.replaceState(state, "", url);
      window.dispatchEvent(new PopStateEvent("popstate", {state}));
    });
    restore(first);
    expect(result.current.filters).toMatchObject({query: "", kind: "", page: 1});
    expect(result.current.query).toBe("");
    expect(window.location.href).toBe(first.url);
    restore(second);
    expect(result.current.filters).toMatchObject({query: "consulta", kind: "expense", page: 2});
    act(() => result.current.nav.navigate("transactions", {search: new URLSearchParams()}));
    expect(result.current.filters).toMatchObject({query: "", kind: "", page: 1});
    expect(window.location.search).toBe("?tab=transactions");
  });

  it("reopens the selected plan and its saved forecast without replaying the prepared budget or the anchor", () => {
    sectionByIdMock.mockReturnValue({});
    const {result} = renderHook(() => useAppNavigation({ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn()}));
    const filters = "plan_month=2026-08&liquidity_account=8&liquidity_from=2026-08-03&liquidity_to=2026-08-07";
    act(() => result.current.navigate("planning", {
      search: new URLSearchParams(filters + "&budget_category=3"), hash: "#planning-objective-create",
    }));
    expect(window.location.hash).toBe("#planning-objective-create");
    act(() => result.current.navigate("accounts"));
    expect(window.location.hash).toBe("");
    expect(window.location.search).toBe("?tab=accounts");
    act(() => result.current.navigate("planning"));
    expect(window.location.search).toBe("?" + filters + "&tab=planning");
    expect(window.location.hash).toBe("");
    act(() => result.current.navigate("planning", {search: new URLSearchParams()}));
    expect(window.location.search).toBe("?tab=planning");
    act(() => result.current.navigate("accounts"));
    act(() => result.current.openPlanningComposer());
    expect(window.location.search).toBe("?tab=planning");
  });

  it("keeps a requested CSV batch only on the explicit review link", async () => {
    sectionByIdMock.mockReturnValue({});
    const {result} = renderHook(() => useAppNavigation({ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn()}));
    await act(async () => result.current.navigate("review", {search: new URLSearchParams("batch=62&focus=csv-review&rule=5")}));
    expect(window.location.search).toBe("?focus=csv-review&batch=62&tab=review");
    await act(async () => result.current.navigate("settings"));
    await act(async () => result.current.navigate("review"));
    expect(window.location.search).toBe("?tab=review");
    await act(async () => result.current.navigate("review", {search: new URLSearchParams("batch=2&focus=bank-review")}));
    expect(window.location.search).toBe("?focus=bank-review&tab=review");
  });

  it("retains a report across unrelated screens but respects a fresh scope from the dashboard", async () => {
    sectionByIdMock.mockReturnValue({});
    const {result} = renderHook(() => useAppNavigation({ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn()}));
    const period = "period=6&basis=all&month=2026-03";
    await act(async () => result.current.navigate("statistics", {search: new URLSearchParams(period)}));
    await act(async () => result.current.navigate("transactions", {search: new URLSearchParams("month=2026-02&kind=income")}));
    await act(async () => result.current.navigate("statistics"));
    expect(window.location.search).toBe("?" + period + "&tab=statistics");
    await act(async () => result.current.navigate("dashboard", {search: new URLSearchParams("period=3&basis=analytics")}));
    await act(async () => result.current.navigate("statistics"));
    expect(window.location.search).toBe("?period=3&basis=analytics&tab=statistics");
    await act(async () => result.current.openNewMovement());
    expect(window.location.search).toBe("?month=2026-02&kind=income&tab=transactions");
  });

  it("observes direct view updates and makes route snapshots safe to read during render", () => {
    const state = window.history.state;
    const snapshot = navigationRouteKey();
    expect(navigationRouteKey()).toBe(snapshot);
    expect(window.history.state).toEqual(state);
    sectionByIdMock.mockReturnValue({});
    const close = vi.fn();
    const {result} = renderHook(() => useAppNavigation({ready: true, onNavigate: close, onOpenNewMovement: vi.fn()}));
    act(() => navigateRoute({tab: "transactions", search: new URLSearchParams("category=2")}));
    expect(result.current.activeTab).toBe("transactions");
    const entry = new URL(result.current.routeKey).searchParams.get("__appEntry");
    expect(entry).toBeTruthy();
    act(() => navigateRoute({tab: "transactions", search: new URLSearchParams("q=café"), history: "replace"}));
    expect(new URL(result.current.routeKey).searchParams.get("q")).toBe("café");
    expect(new URL(result.current.routeKey).searchParams.get("__appEntry")).toBe(entry);
    expect(window.location.search).not.toContain("__appEntry");
    expect(result.current.cachedTabs).toEqual(["transactions"]);
    expect(close).not.toHaveBeenCalled();
  });

  it("preloads the target search and retries a failed warmup without mounting a broken section", async () => {
    const load = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue(undefined);
    sectionByIdMock.mockReturnValue({preload: load});
    const prepare = vi.fn((tab: string, search: URLSearchParams) => ({tab, query: Object.fromEntries(search), url: window.location.search}));
    const {result} = renderHook(() => useAppNavigation({
      ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn(), onPreload: prepare,
    }));
    await act(async () => { await result.current.preload("transactions"); });
    expect(result.current.cachedTabs).toEqual([]);
    await act(async () => { result.current.navigate("transactions", {search: new URLSearchParams("kind=income")}); });
    expect(prepare.mock.results[1]?.value).toMatchObject({
      tab: "transactions", query: {kind: "income"}, url: expect.stringContaining("kind=income"),
    });
    expect(result.current.cachedTabs).toEqual(["transactions"]);
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("starts the explicit query while a different speculative query for the same tab is pending", async () => {
    let finish!: () => void;
    const slow = new Promise<void>((resolve) => {finish = resolve;});
    const searches: {tab: string; query: Record<string, string>; url: string}[] = [];
    sectionByIdMock.mockReturnValue({});
    const {result} = renderHook(() => useAppNavigation({
      ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn(),
      onPreload: (tab, search) => {
        searches.push({tab, query: Object.fromEntries(search), url: window.location.search});
        return slow;
      },
    }));
    act(() => {void result.current.preload("transactions");});
    act(() => result.current.navigate("transactions", {search: new URLSearchParams("q=café")}));
    expect(searches).toEqual([
      {tab: "transactions", query: {}, url: ""},
      {tab: "transactions", query: expect.objectContaining({q: "café"}), url: "?q=caf%C3%A9&tab=transactions"},
    ]);
    await act(async () => {finish(); await slow;});
    expect(result.current.cachedTabs).toEqual(["transactions"]);
  });

  it("preloads sections, absorbs async/sync preload failures, restores popstate, and navigates filtered movement intents", async () => {
    const events: string[] = [];
    sectionByIdMock.mockReturnValue({preload: () => {
      events.push("preload");
      return Promise.reject(new Error("chunk unavailable"));
    }});
    const onAsyncNavigate = vi.fn(() => events.push("navigate"));
    const asyncHook = renderHook(() => useAppNavigation({ready: true, onNavigate: onAsyncNavigate, onOpenNewMovement: vi.fn()}));
    act(() => asyncHook.result.current.navigate("statistics"));
    await act(async () => Promise.resolve());
    expect(events).toEqual(["preload", "navigate"]);
    expect(asyncHook.result.current.activeTab).toBe("statistics");

    resetScenario();
    sectionByIdMock.mockReturnValue({preload: () => {
      throw new Error("synchronous importer failure");
    }});
    const onSyncNavigate = vi.fn();
    const syncHook = renderHook(() => useAppNavigation({ready: true, onNavigate: onSyncNavigate, onOpenNewMovement: vi.fn()}));
    act(() => syncHook.result.current.navigate("statistics"));
    expect(onSyncNavigate).toHaveBeenCalledOnce();
    expect(syncHook.result.current.activeTab).toBe("statistics");

    resetScenario();
    sectionByIdMock.mockReturnValue({});
    const onPopNavigate = vi.fn();
    const popHook = renderHook(() => useAppNavigation({ready: true, onNavigate: onPopNavigate, onOpenNewMovement: vi.fn()}));
    act(() => {
      window.history.replaceState({}, "", "/?tab=review");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(popHook.result.current.activeTab).toBe("review");
    expect(onPopNavigate).toHaveBeenCalledOnce();

    resetScenario();
    sectionByIdMock.mockReturnValue({});
    const onIntentNavigate = vi.fn();
    const intentHook = renderHook(() => useAppNavigation({ready: true, onNavigate: onIntentNavigate, onOpenNewMovement: vi.fn()}));
    act(() => intentHook.result.current.openTransactionIntent({category: 14, kind: "expense", analytics: "included"}));
    expect(intentHook.result.current.activeTab).toBe("transactions");
    expect(window.location.search).toBe("?kind=expense&category=14&analytics=included&tab=transactions");
    expect(onIntentNavigate).toHaveBeenCalledOnce();
    intentHook.unmount();
  });

  it("keeps visited screens during slow preload, repeated entries and history restoration", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => { finish = resolve; });
    const load = vi.fn(() => pending);
    sectionByIdMock.mockReturnValue({preload: load});
    const {result} = renderHook(() => useAppNavigation({ready: true, onNavigate: vi.fn(), onOpenNewMovement: vi.fn()}));
    act(() => result.current.navigate("transactions"));
    const first = result.current.routeKey;
    expect(result.current.cachedTabs).toEqual(["transactions"]);
    act(() => result.current.openNewMovement());
    expect(result.current.routeKey).not.toBe(first);
    expect(result.current.newMovementToken).toBe(1);
    act(() => result.current.openPlanningComposer());
    act(() => result.current.openPlanningComposer());
    expect(result.current.planningComposerToken).toBe(2);
    act(() => {
      window.history.replaceState({}, "", "/?tab=review");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await act(async () => { finish(); await pending; });
    expect(result.current.activeTab).toBe("review");
    expect(result.current.cachedTabs).toEqual(["transactions", "review", "planning"]);
    expect(load).toHaveBeenCalledTimes(2);
  });
});
