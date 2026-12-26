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

function tour(lang, fetch = assert.fail) {
  let update, bar;
  const file = {disabled: false};
  const document = {
    documentElement: {lang},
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
  const window = {fetch};
  runInNewContext(readFileSync(new URL("./public.js", import.meta.url), "utf8"), {document, window, MutationObserver, Response});
  return {window, bar, file, change(next) { document.documentElement.lang = next; update(); }};
}

test("the tour mounts immediately and follows the app language for its banner and blocked writes", async () => {
  const {window, bar, file, change} = tour("fr");
  assert.ok(bar, "the app shell already exists");
  assert.ok(file.disabled);
  const [message, source] = bar.children;
  const repo = "https://github.com/alexregii/cents-finance";
  for (const [lang, text] of notices) {
    change(lang);
    assert.equal(message.textContent, text);
    assert.equal(source.href, lang === "es" ? repo + "/blob/main/README.es.md" : repo);
    const response = await window.fetch("/api/transactions/", {method: "POST"});
    assert.equal(response.status, 405);
    assert.deepEqual(await response.json(), {error: text});
  }
});

// Exercise the actual insertion order without running Rust or opening a ledger.
function seededCategories() {
  const source = readFileSync(new URL("../../backend-rust/src/seed_defaults.rs", import.meta.url), "utf8");
  const rows = [];
  for (const kind of ["expense", "income"]) {
    const groups = source.split("const " + kind.toUpperCase() + "S:")[1].split("\n];")[0];
    for (const [, name, children] of groups.matchAll(/\(\s*"([^"]+)",\s*&\[([^\]]*)\],?\s*\)/g)) {
      const id = rows.length + 1;
      rows.push({id, kind, name, display_name: name, parent_id: null});
      for (const [, child] of children.matchAll(/"([^"]+)"/g)) {
        rows.push({id: rows.length + 1, kind, name: child, display_name: name + " · " + child, parent_id: id});
      }
    }
  }
  assert.equal(rows.length, 83);
  return rows;
}

const categories = seededCategories();
const food = categories[9], groceries = categories[10];
const profile = {
  id: 1, name: "CSV genérico", delimiter: ",", date_format: "%Y-%m-%d", date_column: "date",
  description_column: "description", amount_column: "amount", category_column: "category", subcategory_column: "subcategory",
};

function visitor(lang) {
  let response;
  const calls = [];
  const page = tour(lang, (path, init) => {
    calls.push([path, init]);
    return response;
  });
  return {...page, calls, async read(path, body, init, status = 200) {
    response = Response.json(body, {status});
    const result = await page.window.fetch(path, init);
    assert.equal(result, response);
    return structuredClone(await result.json());
  }};
}

test("every demo family, child and default CSV profile follows this tab's language", async () => {
  const expected = [
    ["fr", "Alimentation", "Courses", "Salaire", "CSV générique"],
    ["de", "Essen und Trinken", "Lebensmittel", "Gehalt", "Standard-CSV"],
    ["en", "Food", "Groceries", "Salary", "Generic CSV"],
    ["es", "Comida", "Supermercado", "Nómina", "CSV genérico"],
  ];
  await Promise.all(expected.map(async ([lang, parent, child, salary, csv]) => {
    const {read} = visitor(lang);
    const data = await read("/api/bootstrap/", {categories, dashboard: {category_rise: {category: groceries.display_name, difference: 8.19}}});
    const rows = data.categories;
    assert.equal(rows.length, categories.length);
    assert.equal(new Set(rows.map(row => row.display_name)).size, rows.length);
    for (const [index, original] of categories.entries()) {
      const {name, display_name} = rows[index];
      assert.ok(name?.trim());
      if (lang !== "es" && original.name !== "Gas") assert.notEqual(name, original.name, lang + " " + original.name);
      assert.equal(display_name, original.parent_id ? rows[original.parent_id - 1].name + " · " + name : name);
      assert.deepEqual(rows[index], {...original, name, display_name});
    }
    if (lang === "es") assert.deepEqual(rows, categories);
    assert.equal(rows[9].name, parent);
    assert.equal(rows[10].name, child);
    assert.equal(rows[68].name, salary);
    assert.deepEqual(data.dashboard.category_rise, {category: parent + " · " + child, difference: 8.19});
    assert.deepEqual(await read("/api/imports/", {profiles: [profile], default_profile_id: 1}),
      {profiles: [{...profile, name: csv}], default_profile_id: 1});
  }));
});

test("only verified category fields change, including nested lists, allocations, budgets and projections", async () => {
  const {read} = visitor("fr");
  const category = {...groceries, name: "Courses", display_name: "Alimentation · Courses"};
  const movement = {id: 11, description: "Supermercado", notes: "Comida", amount: 25.71, category: groceries,
    account: {...groceries}, tags: ["Comida"], allocations: [{category: groceries, amount: 25.71}]};
  const localized = {...movement, category, allocations: [{category, amount: 25.71}]};
  const signal = {label: groceries.display_name, filters: {category: 11, kind: "expense"}, difference: 4.12};
  const budget = {category: groceries, spent: 53.75, limit: 285};
  const data = await read("/api/bootstrap/", {categories: [groceries, food], recent: [movement], budget_items: [budget],
    dashboard: {budget_risk: budget, category_rise: {category: groceries.display_name}},
    signals: [signal, {label: "Comida", filters: {description: "Comida"}}]});
  assert.deepEqual(data.recent, [localized]);
  assert.deepEqual(data.budget_items, [{...budget, category}]);
  assert.deepEqual(data.dashboard.budget_risk, {...budget, category});
  assert.equal(data.dashboard.category_rise.category, groceries.display_name);
  assert.deepEqual(data.signals, [{...signal, label: category.display_name}, {label: "Comida", filters: {description: "Comida"}}]);
  const catalog = await read("/api/categories/", {categories: [groceries], roots: [{...food, children: [groceries]}]});
  assert.deepEqual(catalog.categories, [category]);
  assert.deepEqual(catalog.roots, [{...food, name: "Alimentation", display_name: "Alimentation", children: [category]}]);
  const tx = await read("/api/transactions/?category=11&q=Comida", {results: [movement], filters: {categories: [groceries], accounts: [groceries]}});
  assert.deepEqual(tx, {results: [localized], filters: {categories: [category], accounts: [groceries]}});
  assert.deepEqual(await read("/api/accounts/11/", {recent: [movement]}), {recent: [localized]});
  const plan = await read("/api/planning/?month=2026-03", {projection: {category_watchlist: [signal]}, budgets: [budget],
    subscription_candidates: [{category: {id: 11, name: groceries.name, display_name: groceries.display_name}}]});
  assert.deepEqual(plan.projection.category_watchlist, [{...signal, label: category.display_name}]);
  assert.deepEqual(plan.budgets, [{...budget, category}]);
  assert.deepEqual(plan.subscription_candidates[0].category, {id: 11, name: category.name, display_name: category.display_name});
});

test("period and monthly charts keep original cents, IDs, drill-downs, unknown rows and merchants", async () => {
  const {read} = visitor("de");
  await read("/api/bootstrap/", {categories});
  const family = {family_id: 10, family_name: "Comida", net_expense: 97.31, movements_url: "/?category_family=10"};
  const child = {category_id: 11, name: "Supermercado", refunds_applied: 2.69, movements_url: "/?category=11"};
  const other = {category_id: 4, name: "Electricidad"};
  const merchant = {...family, description: "Comida"};
  const rows = [family, {...family, family_id: 999}, {...family, family_name: "My kitchen"}];
  const report = {
    categories: [{...family, subcategories: [child, other]}],
    income_categories: [{family_id: 69, family_name: "Nómina", income: 2001.02}],
    analysis: {category_matrix: {rows}, merchants: [merchant]}, comparison: {category_drivers: rows, category_variations: rows},
    insights: {spikes: {items: rows}}, basis_reconciliation: {excluded_categories: rows},
    money_map: {nodes: [{kind: "category", id: "category:10", label: "Comida"}, {kind: "income", id: "income", label: "Comida"}]},
  };
  const translated = {...family, family_name: "Essen und Trinken"};
  const mapped = [translated, ...rows.slice(1)];
  for (const path of ["/api/statistics/?period=3", "/api/statistics/2026/03/?basis=all"]) {
    assert.deepEqual(await read(path, report), {
      categories: [{...translated, subcategories: [{...child, name: "Lebensmittel"}, other]}],
      income_categories: [{family_id: 69, family_name: "Gehalt", income: 2001.02}],
      analysis: {category_matrix: {rows: mapped}, merchants: [merchant]}, comparison: {category_drivers: mapped, category_variations: mapped},
      insights: {spikes: {items: mapped}}, basis_reconciliation: {excluded_categories: mapped},
      money_map: {nodes: [{kind: "category", id: "category:10", label: "Essen und Trinken"}, report.money_map.nodes[1]]},
    });
  }
});

test("unknown catalogs, renamed data, technical fields and non-tour reads are preserved", async () => {
  const {read} = visitor("fr");
  const raw = {categories: [food, groceries]};
  assert.deepEqual(await read("/api/categories/", raw), raw);
  const changed = [
    {...groceries, id: 501}, {...groceries, id: "11"}, {...groceries, kind: "income"},
    {...groceries, parent_id: 1}, {...groceries, display_name: "Custom · Supermercado"},
    {...groceries, name: "My groceries"}, {id: 11, name: "Supermercado"}, null,
  ];
  await read("/api/bootstrap/", {categories});
  assert.deepEqual(await read("/api/categories/unused/?days=365", {categories: changed}), {categories: changed});
  const plan = {subscription_candidates: [{category: {...groceries, parent_id: 1}}]};
  assert.deepEqual(await read("/api/planning/", plan), plan);
  const unknown = {categories: [{family_id: 69, family_name: "Nómina"}],
    money_map: {nodes: [{kind: "category", id: ["category:10"], label: "Comida"}]}};
  assert.deepEqual(await read("/api/statistics/", unknown), unknown);
  for (const patch of [{id: 2}, {name: "My CSV"}, {delimiter: ";"}, {amount_column: "total"}, {date_format: "%d.%m.%Y"}]) {
    const data = {profiles: [{...profile, ...patch}], default_profile_id: 1};
    assert.deepEqual(await read("/api/imports/", data), data);
  }
  const ambiguous = {profiles: [profile, {...profile, name: "Other CSV"}], default_profile_id: 1};
  assert.deepEqual(await read("/api/imports/", ambiguous), ambiguous);
  for (const path of ["/api/auth/session/", "/api/other/", "https://example.invalid/api/categories/"]) {
    assert.deepEqual(await read(path, raw), raw);
  }
  assert.deepEqual(await read("/api/categories/", raw, {method: "HEAD"}), raw);
  assert.deepEqual(await read("/api/categories/", raw, undefined, 503), raw);
  const renamedParent = {categories: [{...food, name: "Mine", display_name: "Mine"}, groceries]};
  assert.deepEqual(await read("/api/bootstrap/", renamedParent), renamedParent);
  assert.deepEqual(await read("/api/categories/", raw), raw);
  const duplicate = {categories: [...categories, {...groceries, name: "Mine"}]};
  assert.deepEqual(await read("/api/bootstrap/", duplicate), duplicate);
  assert.deepEqual(await read("/api/bootstrap/", {categories: "not a list"}), {categories: "not a list"});
});

test("search adds at most five verified local results without extra requests, changed queries or duplicate IDs", async () => {
  const {read, calls} = visitor("fr");
  await read("/api/bootstrap/", {categories});
  const group = {id: "transactions", label: "Movimientos", items: [{id: "transaction:11", title: "Supermercado", detail: "Comida"}]};
  const init = {method: "POST", body: JSON.stringify({query: "Courses"})};
  const result = await read("/api/search/", {query: "Courses", groups: [group]}, init);
  const item = {id: "category:11", title: "Alimentation · Courses", detail: "Gasto",
    href: "/?tab=settings&settings_section=classification&category=11"};
  assert.deepEqual(result, {query: "Courses", groups: [group, {id: "categories", label: "Categorías", items: [item]}]});
  assert.deepEqual(calls, [["/api/bootstrap/", undefined], ["/api/search/", {method: "POST", body: '{"query":"Courses"}'}]]);
  const other = {...item, id: "category:500", title: groceries.display_name};
  const existing = {id: "categories", items: [{...item, title: groceries.display_name}, other]};
  const hit = await read("/api/search/", {query: "Courses", groups: [existing]}, init);
  assert.deepEqual(hit.groups[0].items, [item, other]);
  const search = query => read("/api/search/", {query, groups: []}, {method: "POST", body: JSON.stringify({query})});
  assert.equal((await search("LOGEMENT")).groups[0].items.length, 5);
  assert.deepEqual((await search("l")).groups, []);
  const spanish = categories.slice(21, 25).map(row => ({id: "category:" + row.id, title: row.display_name}));
  const full = await read("/api/search/", {query: "sal", groups: [{id: "categories", items: [...spanish, other]}]},
    {method: "POST", body: '{"query":"sal"}'});
  assert.equal(full.groups[0].items.length, 5);
  assert.ok(full.groups[0].items.some(hit => hit.id === "category:69" && hit.title === "Salaire"));
  assert.ok(full.groups[0].items.some(hit => hit.id === other.id && hit.title === other.title));
  await read("/api/bootstrap/", {categories: [food, {...groceries, name: "Changed"}]});
  assert.deepEqual((await search("Courses")).groups, []);
});

test("a saved change reloads this route once, never during startup or with unavailable storage", async () => {
  const {window, change, read} = visitor("en");
  const route = "https://example.invalid/?tab=settings&settings_section=classification&category=11#catalog";
  const reloads = [];
  window.location = {href: route, reload() { reloads.push(this.href); }};
  let saved = "fr";
  window.localStorage = {getItem(key) { assert.equal(key, "app.locale.v1"); return saved; }};
  change("fr");
  await read("/api/bootstrap/", {categories});
  change("fr");
  assert.deepEqual(reloads, []);
  saved = "de";
  change("de");
  change("de");
  assert.deepEqual(reloads, [route]);
  window.localStorage.getItem = () => { throw Error("Storage unavailable"); };
  change("en");
  assert.deepEqual(reloads, [route]);
  assert.equal((await read("/api/categories/", {categories: [groceries]})).categories[0].name, "Groceries");
});
