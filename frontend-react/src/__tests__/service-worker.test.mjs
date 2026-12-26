// @vitest-environment node
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {describe, expect, it, vi} from "vitest";

const serviceWorkerSource = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
  .replace("__CENTS_BUILD__", "build-1");

function createServiceWorker(fetchMock) {
  const listeners = new Map();
  const cache = {
    addAll: vi.fn(async () => undefined), put: vi.fn(async () => undefined),
    match: vi.fn(async () => new Response("installed shell")), delete: vi.fn(async () => true),
  };
  const caches = {
    has: vi.fn(async () => false),
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ["mis-cuentas-shell-v8", "unrelated-app-cache", "mis-cuentas-shell-build-1"]),
    delete: vi.fn(async () => true),
    match: vi.fn(async () => new Response("cached shell")),
  };
  const self = {
    location: {origin: "https://app.test"},
    addEventListener: (type, listener) => listeners.set(type, listener),
    clients: {claim: vi.fn(async () => undefined), matchAll: vi.fn(async () => [])},
    skipWaiting: vi.fn(),
  };
  runInNewContext(serviceWorkerSource, {self, caches, fetch: fetchMock, Request, URL, Promise, Set, Array, Error});
  return {listeners, cache, caches, clients: self.clients};
}

describe("PWA service worker cache", () => {
  it("leaves authenticated responses, attachments and exports to the network", () => {
    const {listeners} = createServiceWorker(vi.fn());
    const respondWith = vi.fn();
    for (const path of ["/api/accounts/", "/api/transactions/", "/api/mcp/summary/", "/adjuntos/3/", "/exportar/excel/"]) {
      listeners.get("fetch")({request: {method: "GET", mode: "cors", url: "https://app.test" + path}, respondWith});
    }
    expect(respondWith).not.toHaveBeenCalled();
  });

  it("keeps one previous build for open tabs and only serves its versioned assets", async () => {
    const network = vi.fn(async () => new Response("live"));
    const {listeners, cache, caches, clients} = createServiceWorker(network);
    const previous = {delete: vi.fn(async () => true)};
    caches.open.mockImplementation(async (name) => {
      if (name === "mis-cuentas-shell-v8") return previous;
      expect(name).toBe("mis-cuentas-shell-build-1");
      return cache;
    });
    clients.matchAll.mockResolvedValue([{}, {}]);
    // A successful installation that never activated must not displace v8.
    caches.keys.mockResolvedValue(["mis-cuentas-shell-v8", "mis-cuentas-shell-unused", "unrelated", "mis-cuentas-shell-build-1"]);
    caches.match.mockImplementation(async (path, {cacheName}) => path === "/" && cacheName === "mis-cuentas-shell-v8" ? new Response("active") : undefined);
    let task;
    listeners.get("activate")({waitUntil: (promise) => { task = promise; }});
    await task;
    expect(cache.put).toHaveBeenCalledWith("/", expect.any(Response));
    expect(cache.delete).toHaveBeenCalledExactlyOnceWith("/index.html");
    expect(previous.delete).toHaveBeenCalledExactlyOnceWith("/");
    expect(caches.delete).toHaveBeenCalledExactlyOnceWith("mis-cuentas-shell-unused");
    expect(clients.claim).toHaveBeenCalledOnce();
    // A third worker may now be waiting, while the first tab still needs v8.
    caches.keys.mockResolvedValue(["mis-cuentas-shell-v8", "mis-cuentas-shell-build-1", "mis-cuentas-shell-waiting"]);
    caches.match.mockImplementation(async (_, {cacheName}) => cacheName === "mis-cuentas-shell-v8" ? new Response("previous") : undefined);
    for (const [path, content] of [["/assets/Plan-a2.js", "previous"], ["/brand/logo.svg", "live"]]) {
      listeners.get("fetch")({request: {method: "GET", url: "https://app.test" + path}, respondWith: (p) => {task = p;}});
      expect(await (await task).text()).toBe(content);
    }
    expect(network).toHaveBeenCalledOnce();
  });

  it.each([false, true])("cleans up an interrupted install without deleting an existing cache (%s)", async (existed) => {
    const {listeners, cache, caches} = createServiceWorker(vi.fn(async () => new Response("html")));
    caches.has.mockResolvedValue(existed);
    cache.addAll.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("offline"));
    let task;
    listeners.get("install")({waitUntil: (promise) => {task = promise;}});
    await expect(task).rejects.toThrow("offline");
    expect(cache.put).not.toHaveBeenCalled();
    if (existed) expect(caches.delete).not.toHaveBeenCalled();
    else expect(caches.delete).toHaveBeenCalledExactlyOnceWith("mis-cuentas-shell-build-1");
  });

  it("still activates if the user cleared the waiting cache", async () => {
    const {listeners, cache, clients} = createServiceWorker(vi.fn());
    cache.match.mockResolvedValue(undefined);
    let task;
    listeners.get("activate")({waitUntil: (promise) => {task = promise;}});
    await task;
    expect(cache.put).not.toHaveBeenCalled();
    expect(clients.claim).toHaveBeenCalledOnce();
  });

  it("installs HTML/hashed assets, cleans old shell caches on activate, and serves shell offline", async () => {
    const installFetch = vi.fn(async () => new Response('<script type="module" src="/assets/app-a1.js"></script><link rel="stylesheet" href="/assets/app-b2.css">'));
    const installSw = createServiceWorker(installFetch);
    let installTask;
    installSw.listeners.get("install")?.({waitUntil: (promise) => { installTask = promise; }});
    await installTask;
    const shellRequest = installFetch.mock.calls[0][0];
    expect(shellRequest.url).toBe("https://app.test/");
    expect(shellRequest.cache).toBe("reload");
    expect(installSw.cache.put).toHaveBeenCalledWith("/index.html", expect.any(Response));
    expect(installSw.cache.addAll).toHaveBeenCalledWith(expect.arrayContaining(["/manifest.es.webmanifest", "/manifest.fr.webmanifest", "/manifest.de.webmanifest", "/fonts/onest-latin.woff2", "/brand/logo.svg?v=3", "/brand/icon-192.png?v=3"]));
    expect(installSw.cache.addAll).toHaveBeenLastCalledWith(["/assets/app-a1.js", "/assets/app-b2.css"]);

    const offlineFetch = vi.fn(async () => { throw new TypeError("offline"); });
    const offlineSw = createServiceWorker(offlineFetch);
    let activateTask;
    offlineSw.listeners.get("activate")?.({waitUntil: (promise) => { activateTask = promise; }});
    await activateTask;
    expect(offlineSw.cache.put).toHaveBeenCalledWith("/", expect.any(Response));
    expect(offlineSw.cache.delete).toHaveBeenCalledWith("/index.html");
    expect(offlineSw.caches.delete).toHaveBeenCalledExactlyOnceWith("mis-cuentas-shell-v8");

    const request = {method: "GET", mode: "navigate", url: "https://app.test/"};
    let navigationTask;
    offlineSw.listeners.get("fetch")({
      request,
      respondWith: (promise) => { navigationTask = promise; },
    });
    const navigationResponse = await navigationTask;
    expect(offlineFetch).toHaveBeenCalledExactlyOnceWith(request);
    expect(offlineSw.caches.match).toHaveBeenCalledWith("/", {cacheName: "mis-cuentas-shell-build-1"});
    expect(navigationResponse).toBeInstanceOf(Response);
    expect(await navigationResponse.text()).toBe("cached shell");
  });
});
