import assert from "node:assert/strict";
import {once} from "node:events";
import test from "node:test";
import {server} from "./gateway.mjs";

test("the public tour keeps the demo login and bootstrap tokens on the server", async t => {
  const visit = globalThis.fetch;
  const calls = [];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const {pathname} = new URL(url);
    calls.push([pathname, options.headers?.cookie]);
    const headers = new Headers();
    headers.append("set-cookie", "csrftoken=internal; Path=/");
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
  assert.equal((await visit(base + "/api/transactions/", {method: "POST"})).status, 405);
  assert.equal((await visit(base + "/exportar/excel/")).status, 404);
  assert.deepEqual(calls, [
    ["/api/auth/session/", undefined],
    ["/api/auth/login/", "csrftoken=internal"],
    ["/api/bootstrap/", "sessionid=server-only"],
  ]);
});
