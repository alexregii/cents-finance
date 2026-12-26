import assert from "node:assert/strict";
import {readdir, readFile} from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import {stableBoundaryViolation} from "./check-architecture.mjs";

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
