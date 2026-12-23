// @vitest-environment node
import {readFileSync} from "node:fs";
import {runInNewContext} from "node:vm";
import {describe, expect, it, vi} from "vitest";

const serviceWorkerSource = readFileSync(new URL("../../public/sw.js", import.meta.url), "utf8")
  .replace("__CENTS_BUILD__", "build-1");

function createServiceWorker(fetchMock) {
  const listeners = new Map();
  const cache = {addAll: vi.fn(async () => undefined), put: vi.fn(async () => undefined)};
  const caches = {
    open: vi.fn(async () => cache),
    keys: vi.fn(async () => ["mis-cuentas-shell-v8", "unrelated-app-cache", "mis-cuentas-shell-build-1"]),
    delete: vi.fn(async () => true),
    match: vi.fn(async () => new Response("cached shell")),
  };
  const self = {
    location: {origin: "https://app.test"},
    addEventListener: (type, listener) => listeners.set(type, listener),
    clients: {claim: vi.fn(async () => undefined)},
    skipWaiting: vi.fn(),
  };
  runInNewContext(serviceWorkerSource, {self, caches, fetch: fetchMock, Request, URL, Promise, Set, Array, Error});
  return {listeners, cache, caches};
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

  it("installs HTML/hashed assets, cleans old shell caches on activate, and serves shell offline", async () => {
    const installFetch = vi.fn(async () => new Response('<script type="module" src="/assets/app-a1.js"></script><link rel="stylesheet" href="/assets/app-b2.css">'));
    const installSw = createServiceWorker(installFetch);
    let installTask;
    installSw.listeners.get("install")?.({waitUntil: (promise) => { installTask = promise; }});
    await installTask;
    const shellRequest = installFetch.mock.calls[0][0];
    expect(shellRequest.url).toBe("https://app.test/");
    expect(shellRequest.cache).toBe("reload");
    expect(installSw.cache.put).toHaveBeenCalledWith("/", expect.any(Response));
    expect(installSw.cache.addAll).toHaveBeenCalledWith(expect.arrayContaining(["/manifest.es.webmanifest", "/fonts/onest-latin.woff2", "/brand/logo.svg?v=3", "/brand/icon-192.png?v=3"]));
    expect(installSw.cache.addAll).toHaveBeenLastCalledWith(["/assets/app-a1.js", "/assets/app-b2.css"]);

    const offlineFetch = vi.fn(async () => { throw new TypeError("offline"); });
    const offlineSw = createServiceWorker(offlineFetch);
    let activateTask;
    offlineSw.listeners.get("activate")?.({waitUntil: (promise) => { activateTask = promise; }});
    await activateTask;
    expect(offlineSw.caches.delete).toHaveBeenCalledExactlyOnceWith("mis-cuentas-shell-v8");

    let navigationResponse;
    offlineSw.listeners.get("fetch")?.({
      request: {method: "GET", mode: "navigate", url: "https://app.test/"},
      respondWith: (promise) => { void promise.then((response) => { navigationResponse = response; }); },
    });
    await vi.waitFor(() => expect(navigationResponse).toBeInstanceOf(Response));
    expect(offlineSw.caches.match).toHaveBeenCalledWith("/", {cacheName: "mis-cuentas-shell-build-1"});
  });
});
