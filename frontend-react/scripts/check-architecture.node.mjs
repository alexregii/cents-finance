import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {copyFile, mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import test from "node:test";

import {stableBoundaryViolation} from "./check-architecture.mjs";
import {ledgerIssues} from "./check-ledger-archetype.mjs";

const sourceRoot = path.resolve("src");
const roots = {
  appRoot: path.join(sourceRoot, "app"),
  featureRoot: path.join(sourceRoot, "features"),
  sharedRoot: path.join(sourceRoot, "shared"),
  uiRoot: path.join(sourceRoot, "ui"),
};

test("las vistas de la app usan contenido directo y editores sin acordeones", async () => {
  for (const root of [roots.appRoot, roots.featureRoot, roots.sharedRoot, roots.uiRoot]) {
    const files = await readdir(root, {recursive: true});
    for (const file of files.filter((name) => name.endsWith(".tsx"))) {
      const module = path.join(root, file);
      const source = await readFile(module, "utf8");
      assert.doesNotMatch(source, /<(?:motion\.)?(?:details|summary|CollapsiblePanel)\b|\bdisclosure-button\b/,
        `Revisa el desplegable en ${path.relative(sourceRoot, module)}. Muestra los datos breves y agrupa la edición en un panel propio.`);
    }
  }
});

test("fronteras de arquitectura y pureza de adapters", async (t) => {
  await t.test("la UI estable no depende de la aplicación ni de sus módulos", () => {
    const uiFile = path.join(roots.uiRoot, "finance", "Ledger.tsx");
    assert.match(stableBoundaryViolation(uiFile, path.join(roots.featureRoot, "transactions", "types.ts"), roots), /ui no puede importar/);
    assert.match(stableBoundaryViolation(uiFile, path.join(roots.appRoot, "AppShell.tsx"), roots), /ui no puede importar/);
    assert.match(stableBoundaryViolation(uiFile, path.join(roots.sharedRoot, "components", "Panel.tsx"), roots), /ui no puede importar shared/);
    assert.equal(stableBoundaryViolation(path.join(roots.featureRoot, "transactions", "View.tsx"), uiFile, roots), null);
  });

  await t.test("las pantallas usan la navegación compartida sin importar la aplicación", () => {
    const view = path.join(roots.featureRoot, "accounts", "AccountsView.tsx");
    assert.match(stableBoundaryViolation(view, path.join(roots.appRoot, "contracts.ts"), roots), /features no pueden importar app/);
    assert.equal(stableBoundaryViolation(view, path.join(roots.sharedRoot, "lib", "navigation.ts"), roots), null);
  });

  await t.test("mantiene la frontera adapter -> UI y rechaza UI -> adapter", () => {
    const adapterFile = path.join(roots.featureRoot, "review", "adapters", "bankReviewAdapter.ts");
    const uiFile = path.join(roots.uiRoot, "finance", "ReviewItem.ts");
    assert.equal(stableBoundaryViolation(adapterFile, uiFile, roots), null);
    assert.match(stableBoundaryViolation(uiFile, adapterFile, roots), /ui no puede importar/);
  });

  await t.test("mantiene los adapters puros y sin dependencias de presentación o transporte", async () => {
    const adapterDirectory = path.join(roots.featureRoot, "review", "adapters");
    const adapterFiles = ["bankReviewAdapter.ts", "csvReviewAdapter.ts", "reviewEditorAdapter.ts", "reviewAdapterSemantics.ts", "reviewAdapterTypes.ts", "reviewDraft.ts"];
    for (const filename of adapterFiles) {
      const source = await readFile(path.join(adapterDirectory, filename), "utf8");
      assert.doesNotMatch(source, /from ["'](?:react|react\/)/);
      assert.doesNotMatch(source, /from ["'][^"']*(?:\/api(?:["'/]|$)|api\.ts|bootstrapApi|navigation)/i);
      assert.doesNotMatch(source, /\b(?:fetch|useState|useEffect|useMemo|useCallback)\s*\(/);
    }
  });
});

test("comprueba imports y reexports reales, y solo sigue ciclos de ejecución", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "architecture-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  for (const dir of ["scripts", "src/ui", "src/features/demo"]) await mkdir(path.join(root, dir), {recursive: true});
  await symlink(path.resolve("node_modules"), path.join(root, "node_modules"), "junction");
  for (const script of ["check-architecture.mjs", "check-architecture-imports.mjs"]) {
    await copyFile(path.join("scripts", script), path.join(root, "scripts", script));
  }
  const sources = {
    "features/demo/DemoView.tsx": "\n".repeat(300),
    "ui/Direct.ts": 'import "../features/demo/DemoView";',
    "ui/Inline.ts": 'import "react"; import "../features/demo/DemoView";',
    "ui/Namespace.ts": 'export * as Demo from "../features/demo/DemoView";',
    "ui/Type.ts": 'import type {Item} from "../features/demo/DemoView";',
    "a.ts": 'import "./a"; import "./b"; import "./b"; import "./base.css"; import type {X} from "./c";',
    "b.ts": 'export * from "./a"; void import("./c");',
    "c.ts": 'import "./b"; import {type X} from "./a"; export type {Y} from "./a";',
    "base.css": "",
    "ui/Comment.tsx": '// import("../missing");\nconst text = <span>import("../missing")</span>;',
  };
  for (const [file, source] of Object.entries(sources)) await writeFile(path.join(root, "src", file), source);
  const result = spawnSync(process.execPath, ["scripts/check-architecture.mjs"], {cwd: root, encoding: "utf8"});
  assert.equal(result.status, 1);
  assert.deepEqual(result.stderr.trim().split(/\r?\n/), [
    "[ERROR] src/a.ts: Ciclo local detectado: a.ts -> a.ts.",
    "[ERROR] src/a.ts: Ciclo local detectado: a.ts -> b.ts -> a.ts.",
    "[ERROR] src/App.tsx: Falta el compositor principal App.tsx.",
    "[ERROR] src/b.ts: Ciclo local detectado: b.ts -> c.ts -> b.ts.",
    "[ERROR] src/features/demo/DemoView.tsx: La vista tiene 300 lineas; el maximo es 299.",
    ...["Direct", "Inline", "Namespace", "Type"].map((file) =>
      `[ERROR] src/ui/${file}.ts: ui no puede importar features/demo/DemoView.tsx.`),
    "Arquitectura React: 9 error(es).",
  ]);
});

test("el ledger monta la importación estable y ordena los slots reales del JSX", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "ledger-"));
  t.after(() => rm(root, {recursive: true, force: true}));
  const production = path.join(root, "TransactionsLedgerSection.tsx");
  const archetype = path.join(root, "LedgerArchetype.tsx");
  const issues = () => ledgerIssues(production, archetype);
  const component = (slots) => `export function LedgerArchetype() { return <>
    {/* data-ledger-slot="header" */}
    ${slots.map((slot) => `<div data-ledger-slot='${slot}' />`).join("")}
  </>; }`;
  const view = (body) => `import {LedgerArchetype as Stable} from "../../ui/finance/LedgerArchetype";
    export function TransactionsLedgerSection() { ${body} }`;
  await writeFile(archetype, component(["header", "selection", "filter", "results"]));
  await writeFile(production, view("return <Stable />;"));
  assert.deepEqual(issues(), []);
  for (const body of [
    "/* <LedgerArchetype /> */ return <Local />;",
    "const Stable = Local; return <Stable />;",
    "const unused = <Stable />; return <Local />;",
  ]) {
    await writeFile(production, view(body));
    assert.match(issues().join(), /no monta/);
  }
  await writeFile(production, view("return <Stable />;").replace("import {", "import type {"));
  assert.match(issues().join(), /no importa/);
  await writeFile(production, view("return <Stable />;"));
  for (const slots of [["selection", "filter", "results"], ["selection", "header", "filter", "results"]]) {
    await writeFile(archetype, component(slots));
    assert.match(issues().join(), /Orden de slots/);
  }
});
