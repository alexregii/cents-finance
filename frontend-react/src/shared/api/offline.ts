import {clearRuleDrafts} from "../lib/categoryRuleDraftHandoff";

const API_CACHE_PREFIX = "miscuentas.api.";
const SESSION_DATA_PREFIX = "miscuentas.session.";

const APP_SHELL_CACHE_PREFIX = "mis-cuentas-shell-";

const cachePolicies: [prefix: string, minutes: number][] = [
  ["/api/bootstrap/", 15],
  ["/api/options/", 7 * 24 * 60],
  ["/api/accounts/", 15],
  ["/api/bank-review/", 5],
  ["/api/statistics/", 5],
  ["/api/planning/", 15],
  ["/api/imports/", 5],
  ["/api/settings/savings-goal/", 15],
  ["/api/settings/automation/", 15],
  ["/api/transactions/", 5],
];

export const cachePolicyFor = (path: string) => cachePolicies.find(([prefix]) => path.startsWith(prefix));
// Only this tab can reuse a response, and only until invalidation or logout.
const responses = new Map<string, string>();
const maxEntries = 48;


type CachedPayload<T> = {
  payload: T;
  cachedAt: string;
  stale: boolean;
};

// Preserve the origin of a cached response without adding fields to server data.
const offlineCopies = new WeakSet<object>();
export const isOfflineCopy = (payload: object) => offlineCopies.has(payload);

export function readCachedGet<T>(path: string): CachedPayload<T> | null {
  const policy = cachePolicyFor(path);
  if (!policy) return null;
  const raw = responses.get(path);
  if (!raw) return null;
  const {payload, cachedAt} = JSON.parse(raw);
  if (payload && typeof payload === "object") offlineCopies.add(payload);
  return {payload, cachedAt, stale: Date.now() - Date.parse(cachedAt) > policy[1] * 60_000};
}

export function clearStoredPayloads(includeSessionData: boolean) {
  responses.clear();
  let storageClean = true;
  try {
    for (const key of Object.keys(localStorage)) {
      if (key.startsWith(API_CACHE_PREFIX) || (includeSessionData && key.startsWith(SESSION_DATA_PREFIX))) localStorage.removeItem(key);
    }
  } catch {
    // Never use the previous session's data if the browser refused to clear it.
    storageClean = false;
  }
  if (includeSessionData) {
    try {clearRuleDrafts();} catch {return false;}
  }
  return storageClean;
}

export async function clearShellCaches() {
  try {
    const names = await window.caches?.keys() ?? [];
    const shells = names.filter((name) => name.startsWith(APP_SHELL_CACHE_PREFIX));
    const removed = await Promise.all(shells.map((name) => window.caches.delete(name)));
    return removed.every(Boolean);
  } catch {
    return false;
  }
}

export function discardPayload(path: string) {
  responses.delete(path);
}

export function savePayload(path: string, payload: unknown) {
  responses.delete(path);
  // A consent is single-use. An offline copy must never offer it again.
  if (path === "/api/bootstrap/" && payload && typeof payload === "object" && "bank_choice" in payload) {
    const {bank_choice: _choice, ...snapshot} = payload;
    payload = snapshot;
  }
  const raw = JSON.stringify({payload, cachedAt: new Date().toISOString()});
  if (raw.length > 1_000_000) return;
  if (responses.size >= maxEntries) responses.delete(responses.keys().next().value!);
  responses.set(path, raw);
}
