import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import {
  auditCssOwnership,
  extractCanonicalThemeNames,
  extractLegacyVisualTokenUses,
  extractRawColorLiterals,
  extractStableUiTokenDefinitions,
  extractStableUiTokenUses,
  normalizeSelector,
  ownerForImport,
  parseLocalCssImports,
  parseCssSelectors,
  parseManifest,
  splitSelectors,
} from "./check-css-ownership.mjs";

test("parseo de selectores, manifiestos, propietarios y tokens CSS", async (t) => {
  await t.test("extrae reglas de @media/@supports e ignora declaraciones y keyframes", () => {
    const css = `
      :root, .button { --literal: "{;}"; color: red; }
      @font-face { font-family: Test; src: url("font.woff2"); }
      @keyframes pulse { from { opacity: 0; } 50% { opacity: .5; } to { opacity: 1; } }
      @media (min-width: 40rem) {
        .button { color: blue; }
        @supports (display: grid) {
          .grid, .thing:is(.a, .b) { display: grid; }
        }
      }
    `;

    assert.deepEqual(
      parseCssSelectors(css).map((entry) => entry.normalized),
      [":root", ".button", ".button", ".grid", ".thing:is(.a,.b)"],
    );
  });

  await t.test("separa y normaliza selectores sin romper comas o espacios en funciones y atributos", () => {
    assert.deepEqual(splitSelectors('.a, :is(.b, .c), [data-label="a, b"]'), [
      ".a",
      ":is(.b, .c)",
      '[data-label="a, b"]',
    ]);
    assert.equal(normalizeSelector(".card  >  .title + [data-x='a b']"), ".card>.title+[data-x='a b']");
    const literal = '.ui-row[data-label="a/*x*/b"]';
    const spaced = '.ui-row[data-label="a b"]';
    const escaped = String.raw`.ui-row[data-label="a\"/*x*/b"]`;
    assert.equal(normalizeSelector(literal), literal);
    assert.deepEqual(parseCssSelectors(`${literal}, ${spaced}, /* fuera */ ${escaped} {}`).map(({normalized}) => normalized),
      [literal, spaced, escaped]);
  });

  await t.test("asigna propietarios por ruta semántica", () => {
    assert.equal(ownerForImport("./styles/foundation/tokens.css"), "foundation");
    assert.equal(ownerForImport("./styles/app/shell.css"), "app");
    assert.equal(ownerForImport("./styles/shared/forms.css"), "shared");
    assert.equal(ownerForImport("./styles/features/statistics.css"), "feature/statistics");
    assert.equal(ownerForImport("./styles/features/review/tables.css"), "feature/review");
    assert.equal(ownerForImport("./styles/integrations/charts/charts.css"), "integrations/charts");
    assert.equal(ownerForImport("./ui/foundations/themes.css"), "ui/foundations");
    assert.equal(ownerForImport("./ui/finance/statement-ledger.css"), "ui/finance");
  });

  await t.test("lee un manifiesto de imports puro", () => {
    assert.deepEqual(
      parseManifest('/* orden de cascada */\n@import "./styles/app/shell.css";\n@import \'./styles/shared/forms.css\';\n'),
      ["./styles/app/shell.css", "./styles/shared/forms.css"],
    );
    assert.throws(() => parseManifest('@import "./styles/app.css";\nbody {}'));
  });

  await t.test("detecta imports locales, tokens estables y themes canónicos", () => {
    assert.deepEqual(parseLocalCssImports('@import "./ui/ui-system.css"; @import url("../features/themes.css");'), [
      "./ui/ui-system.css",
      "../features/themes.css",
    ]);
    const comments = '/* @import "./gone.css"; --ui-missing: red; var(--ui-orphan); [data-theme="basalt"] {} */';
    assert.deepEqual(parseLocalCssImports(comments + '@import "./real.css";'), ["./real.css"]);
    assert.deepEqual(parseLocalCssImports(`.ui-row { content: '@import "./fake.css";'; }`), []);
    assert.deepEqual([...extractStableUiTokenDefinitions(comments)], []);
    assert.deepEqual([...extractStableUiTokenUses(comments)], []);
    assert.deepEqual([...extractCanonicalThemeNames(comments)], []);
    assert.deepEqual([...extractStableUiTokenUses(".ui-row { color: var(--ui-surface); box-shadow: var(--ui-missing); }")], [
      "--ui-surface",
      "--ui-missing",
    ]);
    assert.deepEqual([...extractStableUiTokenDefinitions(":root { --ui-surface: white; }")], ["--ui-surface"]);
    assert.deepEqual([...extractCanonicalThemeNames('[data-theme="mineral"], [data-theme="basalt"] {}')], ["mineral", "basalt"]);
  });

  await t.test("detecta bypasses de tokens visuales y colores literales", () => {
    assert.deepEqual(
      [...extractLegacyVisualTokenUses(".card { color: var(--secondary-label); border-color: var(--separator); }")],
      ["--secondary-label", "--separator"],
    );
    assert.deepEqual(
      [...extractRawColorLiterals(".card { color: #fff; background: rgba(0, 0, 0, .2); outline: oklch(60% .1 240); }")],
      ["#fff", "rgba(0, 0, 0, .2)", "oklch(60% .1 240)"],
    );
    assert.deepEqual(
      [...extractLegacyVisualTokenUses(".card { border-radius: var(--radius-pill); color: var(--ink); }")],
      [],
    );
  });
});

test("auditoría de propiedad CSS y fronteras de themes", async (t) => {
  await t.test("audita compat y propietarios duplicados", async () => {
    const frontendRoot = await mkdtemp(path.join(tmpdir(), "css-ownership-"));
    try {
      await mkdir(path.join(frontendRoot, "src/styles/foundation"), { recursive: true });
      await mkdir(path.join(frontendRoot, "src/styles/shared"), { recursive: true });
      await mkdir(path.join(frontendRoot, "src/styles/compat"), { recursive: true });
      await writeFile(
        path.join(frontendRoot, "src/styles.css"),
        '@import "./styles/foundation/base.css";\n@import "./styles/shared/forms.css";\n',
      );
      await writeFile(path.join(frontendRoot, "src/styles/foundation/base.css"), ".same { color: red; }\n");
      await writeFile(
        path.join(frontendRoot, "src/styles/shared/forms.css"),
        ".same { color: blue; }\n",
      );
      await writeFile(path.join(frontendRoot, "src/styles/compat/legacy.css"), ".legacy {}\n");

      const report = await auditCssOwnership(frontendRoot);
      assert(report.issues.some((issue) => issue.includes("styles/compat debe estar vacío")));
      assert(report.issues.some((issue) => issue.includes("Selector productivo con más de un propietario: .same")));
    } finally {
      await rm(frontendRoot, { recursive: true, force: true });
    }
  });

  await t.test("distingue hojas homónimas del manifiesto e imports TS y exige ambos temas activos", async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "css-themes-"));
    t.after(() => rm(root, {recursive: true, force: true}));
    const src = path.join(root, "src");
    for (const dir of ["ui/foundations", "ui/controls"]) await mkdir(path.join(src, dir), {recursive: true});
    await writeFile(path.join(src, "styles.css"), '@import "./ui/ui-system.css";');
    await writeFile(path.join(src, "ui/ui-system.css"),
      '@import "./foundations/themes.css"; /* @import "./controls/themes.css"; */');
    const themes = path.join(src, "ui/foundations/themes.css");
    const control = path.join(src, "ui/controls/Row.tsx");
    await writeFile(control, 'import "../foundations/themes.css"; // import "./themes.css";');
    await writeFile(path.join(src, "ui/controls/themes.css"),
      '.ui-row { color: var(--ui-missing); } /* [data-theme="mineral"] { color: var(--ui-orphan); } */');
    await writeFile(themes, '[data-theme="mineral"] {} /* [data-theme="basalt"] { --ui-missing: red; } */');
    const {issues} = await auditCssOwnership(root);
    assert.equal(issues.length, 3);
    assert(issues.includes("CSS ui sin importar: ui/controls/themes.css"));
    assert(issues.some((issue) => issue.includes("Theme basalt")));
    assert(issues.some((issue) => issue.includes("--ui-missing")));

    await writeFile(themes, '[data-theme="mineral"] {} [data-theme="basalt"] { --ui-missing: red; }');
    await writeFile(control, 'import "./themes.css";');
    assert.deepEqual((await auditCssOwnership(root)).issues, []);
  });

  await t.test("falla ante token sin foundation, CSS de feature en UI y theme duplicado", async () => {
    const frontendRoot = await mkdtemp(path.join(tmpdir(), "css-boundaries-"));
    try {
      await mkdir(path.join(frontendRoot, "src/ui/foundations"), { recursive: true });
      await mkdir(path.join(frontendRoot, "src/ui/finance"), { recursive: true });
      await mkdir(path.join(frontendRoot, "src/features"), { recursive: true });
      await writeFile(path.join(frontendRoot, "src/styles.css"), '@import "./ui/ui-system.css";\n');
      await writeFile(path.join(frontendRoot, "src/ui/ui-system.css"), [
        '@import "./foundations/tokens.css";',
        '@import "./foundations/themes.css";',
        '@import "./finance/ledger.css";',
        '@import "../features/themes.css";',
      ].join("\n"));
      await writeFile(path.join(frontendRoot, "src/ui/foundations/tokens.css"), ":root { --ui-surface: white; }\n");
      await writeFile(path.join(frontendRoot, "src/ui/foundations/themes.css"), '[data-theme="mineral"] { --paper: white; }\n');
      await writeFile(path.join(frontendRoot, "src/ui/finance/ledger.css"), ".ui-ledger { color: var(--ui-missing); }\n");
      await writeFile(path.join(frontendRoot, "src/features/themes.css"), '[data-theme="mineral"] { --paper: white; }\n');

      const report = await auditCssOwnership(frontendRoot);
      assert(report.issues.some((issue) => issue.includes("src/ui no puede importar features/themes.css")));
      assert(report.issues.some((issue) => issue.includes("--ui-missing")));
      assert(report.issues.some((issue) => issue.includes("Theme mineral debe tener una única definición canónica")));
    } finally {
      await rm(frontendRoot, { recursive: true, force: true });
    }
  });
});
