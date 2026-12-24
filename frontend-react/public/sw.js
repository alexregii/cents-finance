const CACHE_PREFIX = "mis-cuentas-shell-";
const CACHE_NAME = `${CACHE_PREFIX}__CENTS_BUILD__`;
const UI_LAB_PATH = "/ui-lab.html";
const BUILD_ASSETS = [/* __CENTS_ASSETS__ */];
const APP_SHELL = [
  "/manifest.webmanifest",
  "/manifest.es.webmanifest",
  "/fonts/onest-latin.woff2",
  "/brand/logo.svg?v=3",
  "/brand/favicon.svg?v=3",
  "/brand/icon-192.png?v=3",
  "/brand/icon-512.png?v=3",
  "/apple-touch-icon.png?v=3",
  "/favicon.png?v=3",
];

async function installShell() {
  const existed = await caches.has(CACHE_NAME);
  const cache = await caches.open(CACHE_NAME);
  try {
    await cache.addAll(APP_SHELL);
    const shellResponse = await fetch(new Request(new URL("/", self.location.origin), {cache: "reload"}));
    if (!shellResponse.ok) throw new Error("No se pudo instalar el shell actualizado de la aplicación.");
    const shell = await shellResponse.clone().text();
    const assets = [...new Set(Array.from(shell.matchAll(/\b(?:src|href)="(\/assets\/[^\"]+)"/g), ([, path]) => path))];
    await cache.addAll([...new Set([...assets, ...BUILD_ASSETS])]);
    // Only the active worker serves "/" offline. An interrupted or superseded
    // installation must never displace the version still running in a tab.
    await cache.put("/index.html", shellResponse);
  } catch (error) {
    if (!existed) await caches.delete(CACHE_NAME);
    throw error;
  }
}

self.addEventListener("install", (event) => event.waitUntil(installShell()));

self.addEventListener("message", (event) => {
  if (event.data?.type === "SKIP_WAITING") self.skipWaiting();
});

const otherBuilds = async () => (await caches.keys()).filter((name) => name.startsWith(CACHE_PREFIX) && name !== CACHE_NAME);

self.addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE_NAME);
    // The user may have cleared offline data while the worker was waiting.
    const shell = await cache.match("/index.html");
    if (shell) {
      await cache.put("/", shell);
      await cache.delete("/index.html");
    }
    const old = await otherBuilds();
    const windows = await self.clients.matchAll({type: "window", includeUncontrolled: true});
    let retained = false;
    for (const name of old.reverse()) {
      // Only a build which was active has an offline root. Retain its hashed
      // resources, even when a newer install was waiting or never finished.
      if (windows.length && !retained && await caches.match("/", {cacheName: name})) {
        await (await caches.open(name)).delete("/");
        retained = true;
      } else {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

async function cachedAsset(request, versioned) {
  const cached = await caches.match(request, {cacheName: CACHE_NAME, ignoreVary: versioned});
  if (cached || !versioned) return cached;
  for (const name of await otherBuilds()) {
    const asset = await caches.match(request, {cacheName: name, ignoreVary: true});
    if (asset) return asset;
  }
}

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // El laboratorio es una segunda entrada de Vite, no una ruta SPA ni parte de la PWA.
  // Dejarla pasar evita que una caché de la aplicación entregue index.html en su lugar.
  if (url.pathname === UI_LAB_PATH) return;

  if (request.mode === "navigate") {
    event.respondWith(fetch(request).catch(() => caches.match("/", {cacheName: CACHE_NAME})));
    return;
  }

  if (url.pathname.startsWith("/assets/") || url.pathname.startsWith("/brand/") || APP_SHELL.includes(url.pathname + url.search)) {
    event.respondWith(
      cachedAsset(request, url.pathname.startsWith("/assets/")).then((cached) => cached || fetch(request).then((response) => {
        if (!response.ok) return response;
        const copy = response.clone();
        caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
        return response;
      })),
    );
  }
});
