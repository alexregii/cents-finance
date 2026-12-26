import {discardPayload} from "../shared/api/offline";
import {act, cleanup, renderHook, waitFor} from "@testing-library/react";
import {useEffect} from "react";
import {afterEach, beforeEach, expect, it, vi} from "vitest";
import {useAppBootstrap} from "../app/hooks/useAppBootstrap";
import {prefetchDatabaseScreen} from "../app/prefetchScreenData";
import {clearOfflineData, clearSession, readCachedGet, request} from "../shared/api/client";

const options = (label: string) => ({transaction_kinds: [{value: "expense", label}]});
const bootstrap = {csrf_token: "current", metrics: {}, review: {}, dashboard: {}, accounts: [], categories: [], recent: []};

function delayedResponse() {
  let finish!: (response: Response) => void;
  const waiting = new Promise<Response>((resolve) => { finish = resolve; });
  return {waiting, finish};
}

beforeEach(async () => { await clearOfflineData(); });
afterEach(async () => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  await clearOfflineData();
});

it("uses warmed options on first visit, revalidates on refresh, and preserves offline notices", async () => {
  let version = "first";
  const fetch = vi.fn(async (path: string) => {
    if (path === "/api/options/") {
      if (version === "offline") throw new TypeError("offline");
      return Response.json(options(version));
    }
    return Response.json(path === "/api/bootstrap/" ? bootstrap : {results: []});
  });
  const events: string[] = [];
  const offline = () => events.push("offline");
  vi.stubGlobal("fetch", fetch);
  window.addEventListener("miscuentas:offline-cache", offline);
  try {
    await prefetchDatabaseScreen("transactions");
    const onStart = () => events.push("start");
    const {result} = renderHook(() => useAppBootstrap(onStart));
    await act(async () => { await Promise.all([result.current.reload(), result.current.ensureOptions()]); });
    expect(result.current.options).toEqual(options("first"));
    version = "second";
    await act(async () => { await Promise.all([result.current.reload(), result.current.reload()]); });
    expect(result.current.options).toEqual(options("second"));
    version = "offline";
    await act(async () => { await result.current.reload(); });
    expect(result.current.options).toEqual(options("second"));
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      "/api/options/", "/api/transactions/?analytics=all&page=1", "/api/bootstrap/",
      "/api/bootstrap/", "/api/options/", "/api/bootstrap/", "/api/options/",
    ]);
    expect(events).toEqual(["start", "start", "start", "offline"]);
  } finally {
    window.removeEventListener("miscuentas:offline-cache", offline);
  }
});

it("fetches each resource once when StrictMode replays both mount effects", async () => {
  const fetch = vi.fn(async (url: string) => Response.json(url === "/api/bootstrap/" ? bootstrap : options("strict")));
  vi.stubGlobal("fetch", fetch);
  const failures: Error[] = [];
  const {result} = renderHook(() => {
    const app = useAppBootstrap();
    useEffect(() => {
      app.ensureOptions().catch((error) => {if (error.name !== "AbortError") failures.push(error);});
    }, [app.ensureOptions]);
    return app;
  }, {reactStrictMode: true});
  await waitFor(() => {
    expect(result.current.bootstrap).toEqual(bootstrap);
    expect(result.current.options).toEqual(options("strict"));
  });
  expect(result.current.error).toBe("");
  expect(failures).toEqual([]);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(["/api/bootstrap/", "/api/options/"]);
});

it("never restores stale options from memory after a zero-create prepare", async () => {
  let version = "initial";
  const fetch = vi.fn(async (url: string) => Response.json(
    url === "/api/bootstrap/" ? bootstrap : url === "/api/options/" ? options(version) : {created: 0},
  ));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  await request("/api/planning/prepare/", {method: "POST"});
  version = "updated";
  await act(async () => { await Promise.all([result.current.ensureOptions(), result.current.ensureOptions()]); });
  expect(result.current.options).toEqual(options("updated"));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/bootstrap/", "/api/options/", "/api/planning/prepare/", "/api/options/",
  ]);
});

it("keeps an active first visit alive when a concurrent write completes before the options GET", async () => {
  const {waiting, finish} = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(waiting)
    .mockResolvedValueOnce(Response.json({created: 0}))
    .mockResolvedValueOnce(Response.json(options("new")));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const pending = result.current.ensureOptions().catch((error) => error);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await act(async () => {
    await request("/api/planning/prepare/", {method: "POST"});
    finish(Response.json(options("old")));
    await expect(pending).resolves.toEqual(options("new"));
  });
  expect(result.current.options).toEqual(options("new"));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/bootstrap/", "/api/options/", "/api/planning/prepare/", "/api/options/",
  ]);
});

it("drops revoked options from the visible app as well as storage", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json(options("visible")))
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({}, {status: 403}));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  expect(result.current.options).toEqual(options("visible"));
  expect(readCachedGet("/api/options/")?.payload).toEqual(options("visible"));
  await act(async () => { await expect(result.current.reload()).rejects.toMatchObject({status: 403}); });
  expect(result.current.options).toBeNull();
  expect(readCachedGet("/api/options/")).toBeNull();
  expect(localStorage.getItem("miscuentas.api./api/options/")).toBeNull();
});

it("does not start a new session's reads from retained callbacks after unmount", async () => {
  const fetch = vi.fn(async () => Response.json(bootstrap));
  vi.stubGlobal("fetch", fetch);
  const onStart = vi.fn();
  const {result, unmount} = renderHook(() => useAppBootstrap(onStart));
  await waitFor(() => expect(result.current.loading).toBe(false));
  const {ensureOptions, reload} = result.current;
  unmount();
  await clearOfflineData();
  await reload();
  await expect(ensureOptions()).rejects.toMatchObject({name: "AbortError"});
  expect(fetch).toHaveBeenCalledOnce();
  expect(onStart).toHaveBeenCalledOnce();
  expect(localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
});

it("keeps the first bootstrap and options alive if a write invalidates both", async () => {
  const finishes: Array<(response: Response) => void> = [];
  let writing = false;
  const fetch = vi.fn(async (url: string) => {
    if (!writing) return new Promise<Response>((resolve) => finishes.push(resolve));
    return Response.json(url === "/api/bootstrap/" ? bootstrap : url === "/api/options/" ? options("new") : {created: 0});
  });
  vi.stubGlobal("fetch", fetch);
  const onStart = vi.fn();
  const {result} = renderHook(() => useAppBootstrap(onStart));
  const pending = result.current.ensureOptions().catch((error) => error);
  const first = result.current.reload();
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await act(async () => {
    writing = true;
    await request("/api/planning/prepare/", {method: "POST"});
    for (const resolve of finishes) resolve(Response.json({version: "old"}));
    await Promise.all([pending, first]);
  });
  expect(result.current.bootstrap).toEqual(bootstrap);
  expect(result.current.options).toEqual(options("new"));
  expect(onStart).toHaveBeenCalledOnce();
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/bootstrap/", "/api/options/", "/api/planning/prepare/", "/api/bootstrap/", "/api/options/",
  ]);
});

it("joins the replacement bootstrap and options when a mutation is followed by an app reload", async () => {
  const started: {path: string; finish: (value: Response) => void}[] = [];
  vi.stubGlobal("fetch", vi.fn((path: string) => {
    if (path === "/api/planning/prepare/") return Promise.resolve(Response.json({created: 1}));
    return new Promise<Response>((finish) => started.push({path, finish}));
  }));
  const {result} = renderHook(() => useAppBootstrap());
  const first = result.current.reload();
  const visit = result.current.ensureOptions().catch((error) => error);
  await waitFor(() => expect(started).toHaveLength(2));
  await act(async () => { await request("/api/planning/prepare/", {method: "POST"}); });
  expect(started).toHaveLength(4);
  let refresh!: Promise<void>;
  await act(async () => { refresh = result.current.reload(); });
  expect(started.map(({path}) => path)).toEqual(["/api/bootstrap/", "/api/options/", "/api/bootstrap/", "/api/options/"]);
  await act(async () => {
    started[0].finish(Response.json({...bootstrap, csrf_token: "before"}));
    started[1].finish(Response.json(options("old")));
  });
  expect(result.current.bootstrap).toBeNull();
  expect(result.current.options).toBeNull();
  await act(async () => {
    started[2].finish(Response.json(bootstrap));
    started[3].finish(Response.json(options("new")));
    await Promise.all([first, visit, refresh]);
  });
  expect(started).toHaveLength(4);
  expect(result.current.options).toEqual(options("new"));
  expect(result.current.bootstrap).toEqual(bootstrap);
  await expect(visit).resolves.toEqual(options("new"));
});

it("cancels the replacement options request when a write is followed by session invalidation", async () => {
  const {waiting, finish} = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(waiting)
    .mockResolvedValueOnce(Response.json({created: 0}))
    .mockReturnValueOnce(new Promise<Response>(() => {}));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const pending = result.current.ensureOptions().catch((error) => error);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  await act(async () => {
    await request("/api/planning/prepare/", {method: "POST"});
    await clearSession();
    finish(Response.json(options("previous")));
    await expect(pending).resolves.toMatchObject({name: "AbortError"});
  });
  expect(result.current.options).toBeNull();
  expect(fetch).toHaveBeenCalledTimes(4);
  expect(fetch.mock.calls[3][1].signal.aborted).toBe(true);
});

it("removes bootstrap data on denied revalidation even if the cached app was already visible", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({}, {status: 403}));
  vi.stubGlobal("fetch", fetch);
  await request("/api/bootstrap/");
  expect(readCachedGet("/api/bootstrap/")?.payload).toEqual(bootstrap);
  const {result} = renderHook(() => useAppBootstrap());
  expect(result.current.bootstrap).toEqual(bootstrap);
  await waitFor(() => expect(result.current.error).not.toBe(""));
  expect(result.current.bootstrap).toBeNull();
  expect(readCachedGet("/api/bootstrap/")).toBeNull();
  expect(localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
});

it("retains a pending bootstrap if the first options visit follows a write", async () => {
  const {waiting, finish} = delayedResponse();
  const fetch = vi.fn(async (url: string) => Response.json(
    url === "/api/bootstrap/" ? bootstrap : url === "/api/options/" ? options("first") : {created: 0},
  )).mockReturnValueOnce(waiting);
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  const first = result.current.reload();
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  await act(async () => {
    await request("/api/planning/prepare/", {method: "POST"});
    const visit = result.current.ensureOptions();
    finish(Response.json({...bootstrap, csrf_token: "before"}));
    await Promise.all([visit, first]);
  });
  expect(result.current.bootstrap).toEqual(bootstrap);
  expect(result.current.options).toEqual(options("first"));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/bootstrap/", "/api/planning/prepare/", "/api/bootstrap/", "/api/options/",
  ]);
});

it("settles an interrupted reload quietly if the app unmounts during options renewal", async () => {
  const {waiting, finish} = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json(options("first")))
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(waiting);
  vi.stubGlobal("fetch", fetch);
  const {result, unmount} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  let refresh!: Promise<void>;
  await act(async () => { refresh = result.current.reload(); });
  expect(fetch).toHaveBeenCalledTimes(4);
  unmount();
  finish(Response.json(options("late")));
  await expect(refresh).resolves.toBeUndefined();
});

it("shares an options prefetch begun after a write even when older options are visible", async () => {
  let version = "first";
  const fetch = vi.fn(async (url: string) => Response.json(
    url === "/api/bootstrap/" ? bootstrap : url === "/api/options/" ? options(version) : {created: 0},
  ));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  await request("/api/planning/prepare/", {method: "POST"});
  version = "new";
  await prefetchDatabaseScreen("transactions");
  await act(async () => { await result.current.ensureOptions(); });
  expect(result.current.options).toEqual(options("new"));
  expect(fetch.mock.calls.map(([url]) => url)).toEqual([
    "/api/bootstrap/", "/api/options/", "/api/planning/prepare/", "/api/options/", "/api/transactions/?analytics=all&page=1",
  ]);
});

it("replaces a pending prefetch on manual refresh even before the first options result", async () => {
  const {waiting, finish} = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(waiting)
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json(options("fresh")));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const preload = request("/api/options/", {prefetch: true});
  let first!: Promise<unknown>;
  await act(async () => { first = result.current.ensureOptions().catch((error) => error); });
  let refresh!: Promise<void>;
  await act(async () => { refresh = result.current.reload(); });
  await act(async () => {
    finish(Response.json(options("old")));
    await Promise.all([preload, first, refresh]);
  });
  expect(result.current.options).toEqual(options("fresh"));
  await expect(preload).resolves.toEqual(options("fresh"));
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("keeps the retry state visible if an explicit refresh loses bootstrap access", async () => {
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json({error: "Acceso denegado."}, {status: 403}));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.bootstrap).toEqual(bootstrap));
  await act(async () => { await expect(result.current.reload()).rejects.toMatchObject({status: 403}); });
  expect(result.current.bootstrap).toBeNull();
  expect(result.current.error).toBe("Acceso denegado.");
});

it("renews movement options independently even if the bootstrap refresh fails", async () => {
  const initial = delayedResponse();
  const next = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(initial.waiting)
    .mockReturnValueOnce(next.waiting)
    .mockResolvedValueOnce(Response.json(options("current")));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const pending = result.current.ensureOptions().catch((error) => error);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  discardPayload("/api/bootstrap/");
  let refresh!: Promise<unknown>;
  await act(async () => { refresh = result.current.reload().catch((error) => error); });
  const launched = fetch.mock.calls.map(([url]) => url);
  await act(async () => {
    initial.finish(Response.json(options("old")));
    next.finish(Response.json({error: "No disponible"}, {status: 503}));
    await pending;
    await expect(refresh).resolves.toMatchObject({status: 503});
  });
  expect(launched).toEqual(["/api/bootstrap/", "/api/options/", "/api/bootstrap/", "/api/options/"]);
  expect(result.current.options).toEqual(options("current"));
});

it("clears offline copies without ending the active visit or storing its pending result", async () => {
  const pending = delayedResponse();
  const fetch = vi.fn().mockResolvedValueOnce(Response.json(bootstrap)).mockReturnValueOnce(pending.waiting);
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const visit = result.current.ensureOptions().catch((error) => error);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(readCachedGet("/api/bootstrap/")?.payload).toEqual(bootstrap);
  await act(async () => {
    await clearOfflineData();
    pending.finish(Response.json(options("visible")));
    await expect(visit).resolves.toEqual(options("visible"));
  });
  expect(result.current.options).toEqual(options("visible"));
  expect(readCachedGet("/api/bootstrap/")).toBeNull();
  expect(readCachedGet("/api/options/")).toBeNull();
  expect(localStorage.getItem("miscuentas.api./api/options/")).toBeNull();
  expect(localStorage.getItem("miscuentas.api./api/bootstrap/")).toBeNull();
});

it("does not repeat a live visit or restore a deleted copy when another view asks for options", async () => {
  const pending = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockReturnValueOnce(pending.waiting)
    .mockResolvedValueOnce(Response.json(options("restarted")));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.loading).toBe(false));
  const first = result.current.ensureOptions().catch((reason) => reason);
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  expect(readCachedGet("/api/bootstrap/")?.payload).toEqual(bootstrap);
  await act(async () => {
    await clearOfflineData();
    const another = result.current.ensureOptions();
    pending.finish(Response.json(options("original")));
    expect(await Promise.all([first, another])).toEqual([options("original"), options("original")]);
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(readCachedGet("/api/bootstrap/")).toBeNull();
  expect(readCachedGet("/api/options/")).toBeNull();
  expect(localStorage.getItem("miscuentas.api./api/options/")).toBeNull();
});

it("bypasses a warm prefetch on explicit refresh after a mutation", async () => {
  let label = "initial";
  const fetch = vi.fn(async (url: string) => Response.json(
    url === "/api/options/" ? options(label) : url === "/api/bootstrap/" ? bootstrap : {},
  ));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  await request("/api/planning/prepare/", {method: "POST"});
  label = "prefetch";
  await prefetchDatabaseScreen("transactions");
  label = "live";
  await act(async () => { await result.current.reload(); });
  expect(result.current.options).toEqual(options("live"));
});

it("cannot restore options after bootstrap revocation during a parallel refresh", async () => {
  const renewal = delayedResponse();
  const fetch = vi.fn()
    .mockResolvedValueOnce(Response.json(bootstrap))
    .mockResolvedValueOnce(Response.json(options("first")))
    .mockResolvedValueOnce(Response.json({error: "Revocado"}, {status: 403}))
    .mockReturnValueOnce(renewal.waiting);
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await act(async () => { await result.current.ensureOptions(); });
  await act(async () => { await expect(result.current.reload()).rejects.toMatchObject({status: 403}); });
  expect(fetch.mock.calls[3][1].signal.aborted).toBe(true);
  await act(async () => { renewal.finish(Response.json(options("late"))); });
  expect(result.current.bootstrap).toBeNull();
  expect(result.current.options).toBeNull();
  expect(result.current.error).toBe("Revocado");
});

it("revalidates silently on tab return after cooldown and immediately on online", async () => {
  let now = 100_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  const fetch = vi.fn(async () => Response.json(bootstrap));
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.bootstrap).not.toBeNull());
  expect(fetch).toHaveBeenCalledTimes(1);

  Object.defineProperty(document, "visibilityState", {value: "visible", configurable: true});
  now += 5_000;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  expect(fetch).toHaveBeenCalledTimes(1);

  now += 30_000;
  act(() => { document.dispatchEvent(new Event("visibilitychange")); });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));

  act(() => { window.dispatchEvent(new Event("online")); });
  await waitFor(() => expect(fetch).toHaveBeenCalledTimes(3));
});

it.each([
  {now: "2026-12-17T16:59:59.999Z", sync: false},
  {now: "2026-12-17T17:00:00.000Z", sync: true},
  {now: "2026-12-17T18:00:00.000Z", sync: true},
])("starts bank auto-sync at three hours or later ($now)", async ({now, sync}) => {
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(now));
  const staleBootstrap = {
    ...bootstrap,
    connections: [{
      id: 1, bank_name: "Imagin", bank_country: "ES", status: "authorized",
      sync_status: "idle", last_synced_at: "2026-12-17T14:00:00Z", last_error: "",
      authorized_until: "2027-03-01T00:00:00Z", can_sync: true, accounts: [],
    }],
  };
  const fetch = vi.fn(async (url: string, _init: RequestInit) => {
    if (url === "/api/bank-connections/sync/auto/") return Response.json({ok: true, started: 1, connection_ids: [1]}, {status: 202});
    return Response.json(staleBootstrap);
  });
  vi.stubGlobal("fetch", fetch);
  const {result} = renderHook(() => useAppBootstrap());
  await waitFor(() => expect(result.current.bootstrap).toEqual(staleBootstrap));
  const posts = fetch.mock.calls.filter(([, init]) => init.method === "POST");
  expect(posts.map(([url]) => url)).toEqual(sync ? ["/api/bank-connections/sync/auto/"] : []);
});
