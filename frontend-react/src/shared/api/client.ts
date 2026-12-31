import {cachePolicyFor, clearShellCaches, clearStoredPayloads, discardPayload, readCachedGet, savePayload} from "./offline";
import {getCatalog, t, type MessageKey} from "../i18n/catalog";
import {getLocale} from "../i18n/locale";
export {isOfflineCopy, readCachedGet} from "./offline";

let csrfToken = "";
const PREFETCH_TTL_MS = 5_000;
export const AUTH_INVALIDATED_EVENT = "miscuentas:auth-invalidated";

export type ReadOptions = {signal?: AbortSignal; prefetch?: boolean; cache?: "no-cache" | "reload"};

export type ReadVersion = {lifetime: AbortSignal};

type Consumer = {
  track?: ReadVersion;
  intent: "visit" | "prefetch" | "reload";
  resolve: (payload: unknown) => void;
  reject: (reason: unknown) => void;
};

type PendingRead = {
  path: string;
  controller: AbortController;
  consumers: Set<Consumer>;
  init: RequestInit;
  guarded: boolean;
  canPublish: boolean;
  lifetime: AbortSignal;
};

type Prefetched = {payload: unknown; expiresAt: number};
const pending = new Map<string, Set<PendingRead>>();
const prefetched = new Map<string, Prefetched>();
const invalidatingWrites = new Set<Promise<unknown>>();
let activeWrites = 0;
export const WRITES_CHANGED_EVENT = "miscuentas:writes-changed";
export const hasPendingWrites = () => activeWrites > 0;

let data = new AbortController();
let cache = new AbortController();
let session = new AbortController();

// Writes expire cached values and prefetches. Live readers can follow a replacement GET
// in the same session, but must never cross a session boundary.
export const cacheLifetime = () => cache.signal;
export const dataLifetime = () => data.signal;
export const sessionLifetime = () => session.signal;

// A write can outlive its screen. A sensitive read must start after the write
// has invalidated previous values, including when its response was lost.
export const hasPendingInvalidations = () => invalidatingWrites.size > 0;
export async function afterPendingInvalidations<T>(read: () => Promise<T>): Promise<T> {
  const active = sessionLifetime();
  while (invalidatingWrites.size) {
    await Promise.allSettled(invalidatingWrites);
    active.throwIfAborted();
  }
  return read();
}

export const setCsrfToken = (value: string) => {
  csrfToken = value;
};

const readCookie = (name: string) => {
  const match = document.cookie.split("; ").find((row) => row.startsWith(`${name}=`));
  return match ? decodeURIComponent(match.split("=").slice(1).join("=")) : "";
};

export const readCsrfCookie = (mobileReviewPreview: boolean) => (
  readCookie(mobileReviewPreview ? "mobile_review_csrftoken" : "csrftoken")
);

const mobileReviewPreview = import.meta.env.VITE_MOBILE_REVIEW_PREVIEW === "true";

export class ApiError extends Error {
  status: number;
  errors?: Record<string, string[]>;
  code?: string;
  payload?: unknown;

  constructor(message: string, status: number, errors?: Record<string, string[]>, code?: string, payload?: unknown) {
    super(message);
    this.status = status;
    this.errors = errors;
    this.code = code;
    this.payload = payload;
  }
}

// End the old lifetime before starting any replacement. A device purge only
// removes copies. A write also renews live reads. Sign-out cancels every reader.
function invalidate(cause: "write" | "session" | "device", reason?: ApiError) {
  if (cause === "session") {
    invalidatingWrites.clear();
    session.abort(reason);
    session = new AbortController();
  }
  if (cause !== "device") {
    data.abort(reason);
    data = new AbortController();
  }
  cache.abort(reason);
  cache = new AbortController();
  prefetched.clear();
  const cleared = clearStoredPayloads(cause !== "write");
  for (const group of pending.values()) {
    for (const read of group) {
      if (cause === "write" && !read.guarded) replaceTransport(read, read.init);
      else read.canPublish = false;
    }
  }
  return cleared;
}

export async function clearOfflineData() {
  const cleared = invalidate("device");
  return await clearShellCaches() && cleared;
}

export async function clearSession() {
  // The worker caches public assets only. Clear all private payloads and drafts.
  return invalidate("session");
}

// Planning prepare and rule previews can write even with zero matches.
const readOnlyPost = (path: string, result: {ok?: boolean; started?: number; challenge_id?: string} | null) =>
  path === "/api/search/" || path === "/api/categories/merge-preview/" || path === "/api/imports/preview/"
  || /^\/api\/categories\/\d+\/preview-deactivate\/$/.test(path)
  || (path === "/api/bank-connections/sync/auto/" && result?.ok === true && result.started === 0)
  || ((path === "/api/auth/passkeys/" || path === "/api/auth/passkeys/login/") && typeof result?.challenge_id === "string");

const authNoInvalidateRoutes = ["/api/auth/login/", "/api/auth/setup/", "/api/auth/session/", "/api/auth/passkeys/login/"];

const isSessionAuthRoute = (route: string, result: {challenge_id?: string} | null) =>
  ["/api/auth/login/", "/api/auth/setup/", "/api/auth/logout/"].includes(route)
  || (route === "/api/auth/passkeys/login/" && typeof result?.challenge_id !== "string");

export async function downloadZip(path: string) {
  const signal = sessionLifetime();
  const file = await send<Blob>(path, {method: "POST", cache: "no-store", signal}, "POST", true);
  signal.throwIfAborted();
  return file;
}

async function send<T>(path: string, init: RequestInit, method: string, zip = false): Promise<T> {
  const started = session;
  const {signal, body} = init;
  const route = path.split("?", 1)[0];
  const headers = new Headers(init.headers);
  const unsafe = !["GET", "HEAD", "OPTIONS"].includes(method);
  if (body && !(body instanceof FormData) && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  if (unsafe) headers.set("X-CSRFToken", readCsrfCookie(mobileReviewPreview) || csrfToken);

  const response = await fetch(path, {...init, headers, credentials: "same-origin"});
  if (zip && response.ok) {
    if (response.headers.get("Content-Type") !== "application/zip") throw new Error(t("shared.api.operationFailed"));
    const file = await response.blob();
    if (!file.size) throw new Error(t("shared.api.operationFailed"));
    return file as T;
  }
  const payload = await response.json().catch(() => null);
  signal?.throwIfAborted();
  if (!response.ok) {
    const key = `api.${payload?.code}`;
    const localized = Object.prototype.hasOwnProperty.call(getCatalog(getLocale()), key) ? t(key as MessageKey) : undefined;
    const translatedFields = localized && payload?.errors && getLocale() !== "es"
      ? Object.fromEntries(Object.keys(payload.errors).map(field => [field, [localized]]))
      : payload?.errors;
    const error = new ApiError(
      (getLocale() !== "es" && localized) || payload?.error || localized || t("shared.api.operationFailed"),
      response.status,
      translatedFields,
      typeof payload?.code === "string" ? payload.code : undefined,
      payload,
    );
    const isPasskeyPasswordError = route === "/api/auth/passkeys/" && payload?.code === "passkey_password";
    if (response.status === 401 && started === session && !authNoInvalidateRoutes.includes(route) && !isPasskeyPasswordError) {
      invalidate("session", error);
      window.dispatchEvent(new CustomEvent(AUTH_INVALIDATED_EVENT));
    }
    throw error;
  }

  if (unsafe && started === session && !(method === "POST" && readOnlyPost(route, payload))) {
    if (isSessionAuthRoute(route, payload)) await clearSession();
    else if (route !== "/api/auth/passkeys/") invalidate("write");
  }
  return payload;
}

function isAvailabilityError(error: unknown) {
  if (error instanceof ApiError) return error.status >= 500;
  return !(typeof error === "object" && error !== null && "name" in error && error.name === "AbortError");
}

function offlinePayload({path, consumers}: PendingRead, error: unknown) {
  if (error instanceof ApiError && error.status === 403) discardPayload(path);
  if (!isAvailabilityError(error)) return null;
  if (![...consumers].some(({intent}) => intent === "visit")) return null;
  const cached = readCachedGet(path);
  if (cached) {
    window.dispatchEvent(new CustomEvent("miscuentas:offline-cache", {
      detail: {path, cachedAt: cached.cachedAt, stale: cached.stale, ...(error instanceof ApiError && {reason: "server_error"})},
    }));
  }
  return cached;
}

// Only successful, accepted reads supersede older copies of the same URL.
function release(read: PendingRead) {
  const group = pending.get(read.path);
  if (group?.delete(read) && group.size === 0) pending.delete(read.path);
}

function supersedeEarlier(read: PendingRead) {
  for (const earlier of pending.get(read.path) ?? []) {
    if (earlier === read) break;
    earlier.canPublish = false;
  }
  prefetched.delete(read.path);
}

type ReadResult<T> = ReadVersion & {value: T};

function consume<T>(read: PendingRead, intent: Consumer["intent"], signal?: AbortSignal | null, track?: ReadVersion) {
  if (track) track.lifetime = read.lifetime;
  const lifetime = intent === "prefetch" ? cacheLifetime() : sessionLifetime();
  let cancel: () => void;
  const result = new Promise<ReadResult<T>>((resolve, reject) => {
    const consumer: Consumer = {intent, track, resolve: (value) => resolve({value: value as T, lifetime: read.lifetime}), reject};
    read.consumers.add(consumer);
    cancel = () => {
      read.consumers.delete(consumer);
      if (!read.consumers.size) {
        release(read);
        read.controller.abort();
      }
      reject(signal?.reason ?? lifetime.reason);
    };
    signal?.addEventListener("abort", cancel, {once: true});
    lifetime.addEventListener("abort", cancel, {once: true});
  });
  return result.finally(() => {
    signal?.removeEventListener("abort", cancel);
    lifetime.removeEventListener("abort", cancel);
  });
}

async function load<T>(read: PendingRead, shouldCache?: (payload: T) => boolean) {
  const {path, init, controller: {signal}} = read;
  try {
    const payload = await send<T>(path, {...init, signal}, "GET");
    if (signal.aborted) return;
    if (read.canPublish && (!shouldCache || shouldCache(payload))) {
      supersedeEarlier(read);
      savePayload(path, payload);
      if ([...read.consumers].some(({intent}) => intent === "prefetch")) {
        prefetched.set(path, {payload, expiresAt: Date.now() + PREFETCH_TTL_MS});
      }
    }
    for (const consumer of read.consumers) consumer.resolve(payload);
  } catch (error) {
    if (signal.aborted) return;
    if (read.canPublish && error instanceof ApiError && error.status === 403) supersedeEarlier(read);
    const cached = read.canPublish && offlinePayload(read, error);
    for (const consumer of read.consumers) {
      if (cached && consumer.intent === "visit") consumer.resolve(cached.payload);
      else consumer.reject(error);
    }
  } finally {
    if (!signal.aborted) release(read);
  }
}

// Both bypass a warm result, but only a strict reload forbids offline recovery.
const revalidates = ({cache}: RequestInit) => cache === "reload" || cache === "no-cache";

function replaceTransport(read: PendingRead, init: RequestInit) {
  read.controller.abort();
  read.controller = new AbortController();
  read.init = init;
  read.lifetime = dataLifetime();
  read.canPublish = true;
  for (const consumer of read.consumers) {
    if (consumer.track) consumer.track.lifetime = read.lifetime;
  }
  void load(read);
}

export function readWithVersion<T>(
  path: string,
  {prefetch = false, method: _get, track, ...init}: RequestInit & {prefetch?: boolean; track?: ReadVersion} = {},
  shouldCache?: (payload: T) => boolean,
): Promise<ReadResult<T>> {
  if (init.signal?.aborted) return Promise.reject(init.signal.reason);
  const shared = init.cache !== "no-store" && Boolean(cachePolicyFor(path));
  if (!shared && prefetch) return Promise.reject(new Error("La ruta no admite precarga GET."));

  const refresh = revalidates(init);
  const intent = prefetch ? "prefetch" : init.cache === "reload" ? "reload" : "visit";
  const warm = shared && prefetched.get(path);
  if (warm && warm.expiresAt > Date.now() && !shouldCache && !refresh) {
    return Promise.resolve({value: warm.payload as T, lifetime: dataLifetime()});
  }

  // A plan's publication guard belongs to its caller, never to another view.
  const group = pending.get(path) ?? new Set<PendingRead>();
  const previous = shared && !shouldCache && [...group].find((item) => !item.guarded);
  if (previous) {
    const result = consume<T>(previous, intent, init.signal, track);
    if (refresh && !revalidates(previous.init)) replaceTransport(previous, init);
    return result;
  }

  const read: PendingRead = {
    path, controller: new AbortController(), consumers: new Set(), init, guarded: Boolean(shouldCache),
    canPublish: shared, lifetime: dataLifetime(),
  };
  if (shared) {
    if (!shouldCache) prefetched.delete(path);
    group.add(read);
    pending.set(path, group);
  }
  const result = consume<T>(read, intent, init.signal, track);
  void load(read, shouldCache);
  return result;
}

type RequestOptions = RequestInit & {prefetch?: boolean; invalidateOnFailure?: boolean};

export function request<T>(path: string, {invalidateOnFailure, ...init}: RequestOptions = {}, shouldCache?: (payload: T) => boolean): Promise<T> {
  const method = (init.method || "GET").toUpperCase();
  if (method === "GET") {
    const active = sessionLifetime();
    return readWithVersion<T>(path, init, shouldCache).then(({value}) => {
      // Warm reads resolve immediately but can be consumed after sign-out.
      active.throwIfAborted();
      init.signal?.throwIfAborted();
      return value;
    });
  }
  if (init.signal?.aborted) return Promise.reject(init.signal.reason);
  if (init.prefetch) return Promise.reject(new Error("La ruta no admite precarga GET."));
  const active = sessionLifetime();
  if (method === "HEAD" || method === "OPTIONS" || (method === "POST" && readOnlyPost(path.split("?", 1)[0], null))) {
    return send<T>(path, init, method);
  }
  // An editor can disappear while its save is still in flight.
  if (++activeWrites === 1) window.dispatchEvent(new Event(WRITES_CHANGED_EVENT));
  const result = send<T>(path, init, method).finally(() => {
    if (--activeWrites === 0) window.dispatchEvent(new Event(WRITES_CHANGED_EVENT));
  });
  if (!invalidateOnFailure) return result;
  // A conflict or a lost response leaves even a just-prefetched financial read untrustworthy.
  const write: Promise<T> = result.catch((error) => {
    if (!active.aborted) invalidate("write");
    throw error;
  }).finally(() => invalidatingWrites.delete(write));
  invalidatingWrites.add(write);
  return write;
}

export const jsonBody = (input: unknown) => JSON.stringify(input);
