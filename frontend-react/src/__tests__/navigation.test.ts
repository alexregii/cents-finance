import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {
  navigateRoute,
  parseRoute,
  readInitialAction,
  serializeRoute,
  ensureCurrentHistoryEntryId,
  historyEntryId,
  historyParentEntryId,
  navigationRouteKey,
} from "../shared/lib/navigation";
import {primarySections, secondarySections, sectionDefinitions} from "../app/sections";
import {isTransactionIntentHref, transactionIntentHref} from "../shared/lib/transactionIntent";

function resetHistory() {
  window.history.replaceState({}, "", "/");
  vi.restoreAllMocks();
}

describe("app navigation", () => {
  beforeEach(resetHistory);
  afterEach(resetHistory);

  it("preserves navigation groups, tab/action parsing, legacy aliases, transaction intents, and Planning route params", () => {
    expect(sectionDefinitions.map(({id, label}) => ({id, label}))).toEqual([
      {id: "dashboard", label: "Resumen"},
      {id: "transactions", label: "Movimientos"},
      {id: "review", label: "Revisión"},
      {id: "planning", label: "Plan"},
      {id: "accounts", label: "Cuentas"},
      {id: "statistics", label: "Estadísticas"},
      {id: "settings", label: "Ajustes"},
    ]);
    expect(primarySections.map(({id}) => id)).toEqual(["dashboard", "transactions", "review", "statistics"]);
    expect(secondarySections.map(({id}) => id)).toEqual(["planning", "accounts", "settings"]);

    window.history.replaceState({}, "", "/?tab=statistics");
    expect(parseRoute().tab).toBe("statistics");
    window.history.replaceState({}, "", "/?tab=unknown");
    expect(parseRoute().tab).toBe("dashboard");

    const movementsRoute = parseRoute({pathname: "/movimientos/", search: "?q=Restaurantes&kind=expense&analytics=included", hash: "#results"});
    expect(movementsRoute.tab).toBe("transactions");
    expect(serializeRoute(movementsRoute)).toBe("/?q=Restaurantes&kind=expense&analytics=included&tab=transactions#results");

    const automationRoute = parseRoute({pathname: "/", search: "?tab=automations&focus=new-rule&rule=27", hash: ""});
    expect(automationRoute.tab).toBe("settings");
    expect(automationRoute.search.get("focus")).toBe("new-rule");
    expect(automationRoute.search.get("rule")).toBe("27");
    expect(serializeRoute(automationRoute)).toBe("/?tab=settings&focus=new-rule&rule=27");

    const settingsAliasRoute = parseRoute({pathname: "/", search: "?tab=automations&settings_section=classification&focus=new-rule&rule=27", hash: ""});
    expect(settingsAliasRoute.tab).toBe("settings");
    expect(serializeRoute(settingsAliasRoute)).toBe("/?tab=settings&settings_section=classification&focus=new-rule&rule=27");
    navigateRoute({tab: "settings", search: new URLSearchParams("settings_section=imports")});
    expect(window.location.search).toBe("?settings_section=imports&tab=settings");

    expect(transactionIntentHref({})).toBe("/?tab=transactions");
    expect(transactionIntentHref({category: 14, kind: "expense", analytics: "included"})).toBe("/?kind=expense&category=14&analytics=included&tab=transactions");
    expect(transactionIntentHref("/movimientos/?description=Mercado&category=14&unexpected=value#results")).toBe("/?q=Mercado&category=14&tab=transactions#results");
    const purchaseIntent = transactionIntentHref("/?tab=transactions&description=Mercado&statistics_attribution=purchase");
    navigateRoute({tab: "transactions", search: new URL(purchaseIntent, window.location.origin).searchParams});
    expect(window.location.search).toBe("?statistics_attribution=purchase&exact_description=Mercado&tab=transactions");
    expect(isTransactionIntentHref("/?tab=transactions&category=14")).toBe(true);
    expect(isTransactionIntentHref("/?tab=statistics&category=14")).toBe(false);

    navigateRoute({tab: "planning", search: new URLSearchParams("plan_month=2026-08")});
    expect(window.location.search).toBe("?plan_month=2026-08&tab=planning");

    navigateRoute({tab: "planning", search: new URLSearchParams("liquidity_account=4&liquidity_from=2026-10-23&liquidity_to=2026-11-21&liquidity_scenario=conservador&liquidity_day=2026-10-28")});
    expect(window.location.search).toBe("?liquidity_account=4&liquidity_from=2026-10-23&liquidity_to=2026-11-21&liquidity_scenario=conservador&liquidity_day=2026-10-28&tab=planning");

    window.history.replaceState({}, "", "/?action=new-expense&focus=bank");
    expect(readInitialAction()).toEqual({action: "new-expense", focus: "bank"});
    window.history.replaceState({}, "", "/");
    expect(readInitialAction()).toEqual({action: "", focus: ""});
  });

  it("shares dates only between the overview and statistics unless the target is explicit", () => {
    const range = new URLSearchParams("date_from=2026-02-01&date_to=2026-04-30&month=2026-03");
    navigateRoute({tab: "statistics", search: range});
    navigateRoute({tab: "dashboard"});
    expect(parseRoute().search.toString()).toBe(range.toString());
    navigateRoute({tab: "transactions"});
    expect(window.location.search).toBe("?tab=transactions");
    navigateRoute({tab: "transactions", search: range});
    expect(parseRoute().search.get("month")).toBe("2026-03");
    navigateRoute({tab: "statistics"});
    expect(window.location.search).toBe("?tab=statistics");
    navigateRoute({tab: "settings", search: new URLSearchParams("category=9")});
    navigateRoute({tab: "transactions"});
    expect(window.location.search).toBe("?tab=transactions");
  });

  it("tracks history entry ancestry across push/replace and generates distinct internal route keys on repeated URLs", () => {
    window.history.replaceState({}, "", "/?tab=transactions&q=coffee");
    const sourceEntryId = ensureCurrentHistoryEntryId();
    const pushSpy = vi.spyOn(window.history, "pushState");
    const replaceSpy = vi.spyOn(window.history, "replaceState");

    navigateRoute({tab: "statistics"});
    const pushedState = pushSpy.mock.calls[0]?.[0];
    expect(pushSpy).toHaveBeenCalledWith(pushedState, "", "/?tab=statistics");
    expect(historyEntryId(pushedState)).not.toBe(sourceEntryId);
    expect(historyParentEntryId(pushedState)).toBe(sourceEntryId);
    expect(JSON.stringify(pushedState)).not.toContain("coffee");

    const pushedEntryId = historyEntryId(pushedState);
    navigateRoute({tab: "dashboard", history: "replace"});
    const replacedState = replaceSpy.mock.calls[replaceSpy.mock.calls.length - 1]?.[0];
    expect(replaceSpy).toHaveBeenLastCalledWith(replacedState, "", "/");
    expect(historyEntryId(replacedState)).toBe(pushedEntryId);
    expect(historyParentEntryId(replacedState)).toBe(sourceEntryId);

    resetHistory();
    const categorySearch = new URLSearchParams("settings_section=classification&category=3");
    navigateRoute({tab: "settings", search: categorySearch});
    const browserUrl = window.location.href;
    const firstRouteKey = navigationRouteKey();
    navigateRoute({tab: "settings", search: categorySearch});
    const secondRouteKey = navigationRouteKey();
    expect(window.location.href).toBe(browserUrl);
    expect(firstRouteKey).not.toBe(secondRouteKey);
    expect(new URL(firstRouteKey).searchParams.get("__appEntry")).not.toBe(new URL(secondRouteKey).searchParams.get("__appEntry"));
  });
});
