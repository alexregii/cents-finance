import {mkdtemp, readFile, rm, writeFile} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it} from "vitest";
import {versionShell} from "./version-shell.mjs";

it("updates the installed shell when Vite changes the entry point, with no build-time noise", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cents-shell-"));
  const build = async (entry) => {
    const worker = join(directory, "sw.js");
    await writeFile(worker, "__CENTS_BUILD__");
    await writeFile(join(directory, "index.html"), `<script src="/assets/${entry}.js"></script>`);
    await versionShell(directory);
    return readFile(worker, "utf8");
  };
  try {
    for (const name of ["manifest.webmanifest", "manifest.es.webmanifest", "manifest.fr.webmanifest", "manifest.de.webmanifest"]) await writeFile(join(directory, name), "{}");
    const first = await build("one");
    expect(first).toMatch(/^[a-f0-9]{20}$/);
    expect(await build("one")).toBe(first);
    expect(await build("two")).not.toBe(first);
    for (const locale of ["fr", "de"]) {
      const file = join(directory, "manifest." + locale + ".webmanifest");
      await writeFile(file, JSON.stringify({lang: locale}));
      expect(await build("one")).not.toBe(first);
      await writeFile(file, "{}");
    }
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});

it("precaches the main graph, including lazy views and CSS, without unrelated entries", async () => {
  const directory = await mkdtemp(join(tmpdir(), "cents-chunks-"));
  const chunk = (name, isEntry = false) => ({type: "chunk", fileName: "assets/" + name + "-abc.js", name, isEntry, imports: [], dynamicImports: []});
  const main = chunk("main", true), view = chunk("Plan"), library = chunk("shared"), other = chunk("other", true);
  main.dynamicImports.push(view.fileName);
  view.imports.push(library.fileName, main.fileName);
  view.viteMetadata = {importedCss: new Set(["assets/plan-def.css"])};
  const bundle = Object.fromEntries([main, view, library, other].map(item => [item.fileName, item]));
  try {
    for (const file of ["index.html", "manifest.webmanifest", "manifest.es.webmanifest", "manifest.fr.webmanifest", "manifest.de.webmanifest"]) await writeFile(join(directory, file), "{}");
    const worker = join(directory, "sw.js");
    const missingMarker = "[]\n__CENTS_BUILD__";
    await writeFile(worker, missingMarker);
    await expect(versionShell(directory, bundle)).rejects.toThrow("Missing service worker assets marker");
    expect(await readFile(worker, "utf8")).toBe(missingMarker);

    await writeFile(worker, "[/* __CENTS_ASSETS__ */]\\n__CENTS_BUILD__");
    await versionShell(directory, bundle);
    expect(JSON.parse((await readFile(worker, "utf8")).split("\\n")[0])).toEqual([
      "/assets/Plan-abc.js", "/assets/main-abc.js", "/assets/plan-def.css", "/assets/shared-abc.js",
    ]);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
