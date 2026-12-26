import assert from "node:assert/strict";
import {once} from "node:events";
import {readFileSync} from "node:fs";
import test from "node:test";
import {runInNewContext} from "node:vm";
import {server} from "./gateway.mjs";

const notices = [
  ["fr", "Démo en lecture seule"],
  ["es", "Demo de solo lectura"],
  ["it", "Read-only demo"],
  ["de", "Demo im Lesemodus"],
  ["en", "Read-only demo"],
];

test("the public tour keeps tokens private and serves only the four supported manifests", async t => {
  const visit = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const {pathname} = new URL(url);
    calls.push([pathname, options.headers?.cookie]);
    const headers = new Headers();
    headers.append("set-cookie", "csrftoken=internal; Path=/");
    if (pathname.endsWith(".webmanifest")) return new Response(pathname, {headers});
    if (pathname === "/api/auth/login/") {
      headers.append("set-cookie", "sessionid=server-only; HttpOnly; Path=/");
      return Response.json({
        demo_mode: true, authenticated: true, username: "demo",
        csrf_token: "internal", private_field: "internal",
      }, {headers});
    }
    if (pathname === "/api/auth/session/") {
      return Response.json({demo_mode: true, setup_required: false, csrf_token: "internal"}, {headers});
    }
    if (pathname === "/api/bootstrap/") {
      return Response.json({csrf_token: "internal", accounts: [{name: "Example"}]}, {headers});
    }
    throw Error("Unexpected upstream request");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const base = "http://127.0.0.1:" + server.address().port;
  for (const path of ["/api/auth/session/", "/api/bootstrap/?language=en"]) {
    const response = await visit(base + path, {headers: {cookie: "sessionid=visitor"}});
    assert.equal(response.status, 200);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const data = await response.json();
    assert.equal(data.csrf_token, "");
    assert.doesNotMatch(JSON.stringify(data), /internal|server-only/);
    if (path.includes("bootstrap")) assert.equal(data.accounts[0].name, "Example");
    else assert.equal(data.authenticated && data.demo_mode, true);
  }
  const manifests = ["/manifest.webmanifest", "/manifest.es.webmanifest", "/manifest.fr.webmanifest", "/manifest.de.webmanifest"];
  for (const path of manifests) {
    const response = await visit(base + path, {headers: {cookie: "sessionid=visitor"}});
    assert.equal(response.status, 200, path);
    assert.equal(response.headers.has("set-cookie"), false);
    assert.equal(await response.text(), path);
  }
  assert.equal((await visit(base + "/manifest.it.webmanifest")).status, 404);
  for (const [lang, text] of notices) {
    const response = await visit(base + "/api/transactions/", {
      method: "POST", headers: {"accept-language": lang === "fr" ? "fr-CA,en;q=0.8" : lang},
    });
    assert.equal(response.status, 405);
    assert.deepEqual(await response.json(), {error: text});
  }
  assert.equal((await visit(base + "/exportar/excel/")).status, 404);
  assert.deepEqual(calls, [
    ["/api/auth/session/", undefined],
    ["/api/auth/login/", "csrftoken=internal"],
    ["/api/bootstrap/", "sessionid=server-only"],
    ...manifests.map(path => [path, undefined]),
  ]);
});

test("the tour mounts immediately and follows the app language for its banner and blocked writes", async () => {
  let update, bar;
  const file = {disabled: false};
  const document = {
    documentElement: {lang: "fr"},
    createElement: () => ({style: {}, append(...children) { this.children = children; }}),
    querySelector: selector => selector === ".app-shell",
    querySelectorAll: selector => selector === "input[type=file]:not(:disabled)" && !file.disabled ? [file] : [],
    body: {prepend(node) { assert.equal(bar, undefined); bar = node; node.isConnected = true; }},
  };
  class MutationObserver {
    constructor(callback) { update = callback; }
    observe(target, options) {
      assert.equal(target, document.documentElement);
      assert.ok(options.attributes && options.attributeFilter.includes("lang"));
    }
  }
  const window = {fetch: assert.fail};
  runInNewContext(readFileSync(new URL("./public.js", import.meta.url), "utf8"), {document, window, MutationObserver, Response});
  assert.ok(bar, "the app shell already exists");
  assert.ok(file.disabled);
  const [message, source] = bar.children;
  const repo = "https://github.com/alexregii/cents-finance";
  for (const [lang, text] of notices) {
    if (document.documentElement.lang !== lang) {
      document.documentElement.lang = lang;
      update();
    }
    assert.equal(message.textContent, text);
    assert.equal(source.href, lang === "es" ? repo + "/blob/main/README.es.md" : repo);
    const response = await window.fetch("/api/transactions/", {method: "POST"});
    assert.equal(response.status, 405);
    assert.deepEqual(await response.json(), {error: text});
  }
});
