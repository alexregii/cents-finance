// The tour has its own disposable ledger, with no volumes or credentials.
import http from "node:http";
import {readFileSync} from "node:fs";

const boot = readFileSync(new URL("./public.js", import.meta.url));
const readOnly = new Map([
  ["es", "Demo de solo lectura"],
  ["fr", "Démo en lecture seule"],
  ["de", "Demo im Lesemodus"],
]);
const api = new Set([
  "bootstrap", "options", "dashboard/overview", "dashboard/preferences", "dashboard/snapshot",
  "transactions", "accounts", "bank-review", "imports", "statistics", "monthly-closes", "planning",
  "planning/calendar", "planning/liquidity", "categories", "category-rules", "category-rule-applications",
  "category-rules/conflicts", "categories/unused", "categories/duplicates", "import-profiles", "saved-views", "recovery",
]);
const file = /^\/(?:assets\/[\w.-]+\.(?:css|js|svg)|fonts\/[\w.-]+\.woff2|(?:brand\/)?[\w-]+\.(?:png|svg)|manifest(?:\.(?:es|fr|de))?\.webmanifest|sw\.js)?$/;
const details = /^\/api\/(?:accounts\/\d+(?:\/reconciliations)?|transactions\/\d+|statistics\/\d{4}\/\d{1,2})\/$/;
const upstream = "http://app:8080";
const call = (path, init) => fetch(upstream + path, {...init, redirect: "error", signal: AbortSignal.timeout(8000)});
function cookie(response, name) {
  const values = response.headers.getSetCookie().filter(value => value.startsWith(name + "="));
  if (values.length !== 1) throw Error("Missing demo cookie");
  return values[0].split(";")[0];
}

let session, pending;
async function signIn() {
  const response = await call("/api/auth/session/");
  const state = await response.json();
  if (state.demo_mode !== true || state.setup_required) throw Error("Demo required");
  const login = await call("/api/auth/login/", {
    method: "POST",
    headers: {cookie: cookie(response, "csrftoken"), origin: upstream, "content-type": "application/json", "x-csrftoken": state.csrf_token},
    body: JSON.stringify({username: "demo", password: "Cents-Demo-2026!"}),
  });
  const info = await login.json();
  if (!info.demo_mode || !info.authenticated || info.username !== "demo") throw Error("Demo unavailable");
  // Only the gateway needs the real login. Keep that cookie out of both
  // public JSON responses and discard the CSRF cookie after signing in.
  session = {
    cookie: cookie(login, "sessionid"),
    info: {
      ok: true, required: true, authenticated: true, username: "demo",
      expires_at: null, csrf_token: "", setup_required: false, setup_code_required: false,
      demo_mode: true, passkeys_enabled: false, time_zone: info.time_zone,
    },
    renewAt: Date.now() + 3600000,
  };
  return session;
}

function credential() {
  if (session?.renewAt > Date.now()) return session;
  pending ??= signIn().finally(() => { pending = undefined; });
  return pending;
}

const headers = {
  "cache-control": "private, no-store",
  "content-security-policy": "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
  "referrer-policy": "no-referrer",
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "x-robots-tag": "noindex, nofollow",
};
let active = 0, allowance = 160;
setInterval(() => { allowance = 160; }, 1000).unref();

export const server = http.createServer({maxHeaderSize: 16384, headersTimeout: 8000, requestTimeout: 12000}, async (req, res) => {
  function send(code, body, type = "application/json") {
    res.writeHead(code, {...headers, "content-type": type});
    res.end(body);
  }
  function deny(code) {
    const language = req.headers["accept-language"]?.split(/[-,;]/, 1)[0].toLowerCase();
    send(code, JSON.stringify({error: readOnly.get(language) ?? "Read-only demo"}));
  }
  if (--allowance < 0 || active >= 32) return deny(429);
  const search = req.method === "POST" && req.url === "/api/search/";
  if (!search && !["GET", "HEAD"].includes(req.method)) return deny(405);
  if (req.url.length > 2048) return deny(414);
  const path = req.url.split("?")[0];
  if (!/^\/[A-Za-z0-9_./-]*$/.test(path) || path.includes("..") || path.includes("//")) return deny(404);
  if (path === "/tour.js") return send(200, boot, "text/javascript; charset=utf-8");
  const asset = file.test(path);
  const collection = path.startsWith("/api/") && path.endsWith("/") && api.has(path.slice(5, -1));
  if (!search && !asset && path !== "/api/auth/session/" && !details.test(path) && !collection) return deny(404);
  active++;
  try {
    let url = req.url;
    if (search) {
      // Only a validated query travels to the internal read-only GET route.
      const size = Number(req.headers["content-length"]);
      if (!Number.isInteger(size) || size <= 0 || size > 1024) return deny(413);
      if (req.headers["content-type"]?.split(";")[0] !== "application/json") return deny(415);
      let raw = "";
      req.setEncoding("utf8");
      for await (const chunk of req) raw += chunk;
      let q;
      try { q = JSON.parse(raw)?.query; } catch { return deny(400); }
      if (typeof q !== "string" || q.length > 160) return deny(400);
      url = "/api/search/?" + new URLSearchParams({q});
    }
    const user = asset ? null : await credential();
    if (path === "/api/auth/session/") return send(200, JSON.stringify(user.info));
    const extra = path === "/api/statistics/" ? {prefer: 'include="income_categories"'} : {};
    const response = await call(url, {headers: asset ? {} : {cookie: user.cookie, ...extra}});
    if (response.status === 401) {
      session = undefined;
      return deny(503);
    }
    if (!response.ok) return deny(response.status);
    if (path === "/api/bootstrap/") {
      const data = await response.json();
      return send(200, JSON.stringify({...data, csrf_token: ""}));
    }
    let body = Buffer.from(await response.arrayBuffer());
    if (path === "/") body = Buffer.from(body.toString().replace("<head>", '<head><script src="/tour.js"></script>'));
    send(200, body, response.headers.get("content-type") || "application/octet-stream");
  } catch {
    if (!res.headersSent) deny(503);
  } finally {
    active--;
  }
});
server.maxConnections = 96;
if (import.meta.main) server.listen(8080, "0.0.0.0");
