import {useSyncExternalStore} from "react";
import {transactionFilterKeys, type TransactionIntent} from "./transactionIntent";

export type Tab = "dashboard" | "transactions" | "review" | "planning" | "accounts" | "statistics" | "settings";

export interface RouteOptions {
  search?: URLSearchParams;
  hash?: string;
  history?: "push" | "replace";
}

export interface AppNavigation {
  activeTab: Tab;
  navigate: (tab: Tab, transition?: RouteOptions) => void;
  openNewMovement: () => void;
  openPlanningComposer: () => void;
  openTransactionIntent: (intent: TransactionIntent, options?: {history?: "push" | "replace"}) => void;
}

interface NavigationRoute {
  pathname: string;
  tab: Tab;
  search: URLSearchParams;
  hash: string;
}

const historyEntryIdKey = "__appHistoryEntryId";
const historyParentIdKey = "__appHistoryParentId";
let historyEntrySequence = 0;

const historyStateRecord = (state: unknown): Record<string, unknown> => (
  state && typeof state === "object" && !Array.isArray(state) ? state as Record<string, unknown> : {}
);

const newHistoryEntryId = (): string => {
  const randomId = window.crypto?.randomUUID?.();
  return randomId || `${Date.now().toString(36)}-${(++historyEntrySequence).toString(36)}`;
};

export const historyEntryId = (state: unknown = window.history.state): string | null => {
  const value = historyStateRecord(state)[historyEntryIdKey];
  return typeof value === "string" ? value : null;
};

export const historyParentEntryId = (state: unknown = window.history.state): string | null => {
  const value = historyStateRecord(state)[historyParentIdKey];
  return typeof value === "string" ? value : null;
};

export const ensureCurrentHistoryEntryId = (): string => {
  const state = historyStateRecord(window.history.state);
  const existingId = historyEntryId(state);
  if (existingId) return existingId;
  const entryId = newHistoryEntryId();
  window.history.replaceState({...state, [historyEntryIdKey]: entryId}, "");
  return entryId;
};

export const navigationRouteKey = (): string => {
  // Keep the focus signal distinct for repeated history entries without changing the visible URL.
  const url = new URL(window.location.href);
  const entry = historyEntryId();
  if (entry) url.searchParams.set("__appEntry", entry);
  else url.searchParams.delete("__appEntry");
  return url.href;
};

// pushState/replaceState are silent. Notify all views through the same subscription as Back/Forward.
type RouteListener = (event?: PopStateEvent) => void;
const listeners = new Set<RouteListener>();
const publish = (event?: PopStateEvent) => listeners.forEach((listener) => listener(event));

export function subscribeRoute(listener: RouteListener) {
  if (!listeners.size) window.addEventListener("popstate", publish);
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) window.removeEventListener("popstate", publish);
  };
}

const fixedRoute = () => () => {};

// The shell subscribes once and supplies each mounted screen with its own URL.
// A screen mounted on its own can use the same history directly.
export function useRouteKey(scopedRoute?: string) {
  return useSyncExternalStore(scopedRoute ? fixedRoute : subscribeRoute, () => scopedRoute || navigationRouteKey());
}

const reportParams = ["period", "basis", "date_from", "date_to", "month"];
const ownedParams: Record<Tab, readonly string[]> = {
  // El resumen comparte explícitamente el alcance estadístico para conservar el contexto de decisión al volver desde el informe.
  dashboard: reportParams,
  transactions: transactionFilterKeys,
  review: ["focus"],
  planning: ["plan_month", "budget_category", "liquidity_account", "liquidity_from", "liquidity_to", "liquidity_scenario", "liquidity_day"],
  accounts: ["account"],
  statistics: reportParams,
  settings: ["settings_section", "focus", "rule", "category"],
};

const ownedSearch = (tab: Tab, search: URLSearchParams) => {
  const next = new URLSearchParams();
  ownedParams[tab].forEach((key) => { const value = search.get(key); if (value) next.set(key, value); });
  if (tab === "review" && next.get("focus") === "csv-review" && search.has("batch")) {
    next.set("batch", search.get("batch")!);
  }
  if (tab === "review" && next.get("focus") === "review-rules" && search.has("rule")) {
    next.set("rule", search.get("rule")!);
  }
  return next;
};

const tabFromSearch = (search: URLSearchParams): Tab | null => {
  const value = search.get("tab");
  if (value === "automations") return "settings";
  return value && Object.prototype.hasOwnProperty.call(ownedParams, value) ? value as Tab : null;
};

const movementsPath = /^\/movimientos\/?$/;

export const parseRoute = (location: Pick<Location, "pathname" | "search" | "hash"> = window.location): NavigationRoute => {
  const search = new URLSearchParams(location.search);
  const tab = tabFromSearch(search) || (movementsPath.test(location.pathname) ? "transactions" : "dashboard");
  return {pathname: location.pathname, tab, search, hash: location.hash};
};

export const serializeRoute = ({pathname, tab, search, hash}: NavigationRoute): string => {
  const nextSearch = new URLSearchParams(search);
  if (tab === "dashboard") nextSearch.delete("tab");
  else nextSearch.set("tab", tab);
  const canonicalPathname = movementsPath.test(pathname) ? "/" : pathname;
  return `${canonicalPathname}${nextSearch.toString() ? `?${nextSearch.toString()}` : ""}${hash}`;
};

// Only the overview and statistics share a filter scope. Identical query
// names in other sections (month, category, focus) have different meanings.
export function searchForTab(tab: Tab, current = parseRoute()) {
  return ownedParams[tab] === ownedParams[current.tab] ? current.search : new URLSearchParams();
}

// Only plain tab switches restore earlier filters. History and explicit links
// already contain their complete search, including the empty search.
export function resumeSearch(tab: Tab, remembered?: string) {
  const current = parseRoute();
  const shared = searchForTab(tab, current);
  if (!remembered || current.tab === tab || tab === "review") return shared;
  if (tab === "statistics" && reportParams.some((key) => shared.has(key))) return shared;
  const search = new URL(remembered).searchParams;
  search.delete("budget_category");
  return search;
}

export function screenUrl(tab: Tab, search: URLSearchParams) {
  const route = serializeRoute({pathname: location.pathname, tab, search: ownedSearch(tab, search), hash: ""});
  return new URL(route, location.origin).href;
}

export const navigateRoute = ({tab, search, hash, history = "push"}: RouteOptions & {tab: Tab}): void => {
  const current = parseRoute();
  const currentState = historyStateRecord(window.history.state);
  const url = serializeRoute({
    ...current, tab, search: ownedSearch(tab, search ?? searchForTab(tab, current)),
    hash: hash ?? (tab === current.tab ? current.hash : ""),
  });
  if (history === "replace" && historyEntryId() && url === location.pathname + location.search + location.hash) return;
  const currentEntryId = ensureCurrentHistoryEntryId();
  const nextEntryId = history === "push" ? newHistoryEntryId() : currentEntryId;
  const nextState: Record<string, unknown> = {...currentState, [historyEntryIdKey]: nextEntryId};
  if (history === "push") nextState[historyParentIdKey] = currentEntryId;
  window.history[history === "replace" ? "replaceState" : "pushState"](nextState, "", url);
  publish();
};

export const readInitialAction = () => {
  const {search: params} = parseRoute();
  return {
    action: params.get("action") || "",
    focus: params.get("focus") || "",
  };
};
