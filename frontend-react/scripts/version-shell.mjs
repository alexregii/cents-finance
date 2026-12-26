import {createHash} from "node:crypto";
import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";

// Follow the main entry through shared chunks and views loaded on demand.
function applicationAssets(bundle) {
  const paths = new Set();
  function visit(path) {
    const chunk = bundle[path];
    if (!chunk || paths.has(path)) return;
    if (chunk.type !== "chunk") return;
    paths.add(path);
    for (const css of chunk.viteMetadata?.importedCss ?? []) paths.add(css);
    for (const child of [...chunk.imports, ...chunk.dynamicImports]) visit(child);
  }
  for (const chunk of Object.values(bundle)) {
    if (chunk.type === "chunk" && chunk.isEntry && chunk.name === "main") visit(chunk.fileName);
  }
  return [...paths].filter(path => /^assets\/[\w.-]+\.(js|css)$/.test(path)).sort().map(path => "/" + path);
}

export async function versionShell(directory, bundle = {}) {
  const script = join(directory, "sw.js");
  const source = await readFile(script, "utf8");
  if (!source.includes("__CENTS_BUILD__")) throw new Error("Missing service worker version marker");
  const assets = applicationAssets(bundle);
  if (Object.keys(bundle).length && !assets.length) throw new Error("Missing main app assets");
  const marker = "/* __CENTS_ASSETS__ */";
  if (assets.length && !source.includes(marker)) throw new Error("Missing service worker assets marker");
  const scriptWithAssets = source.replace(marker, () => JSON.stringify(assets).slice(1, -1));
  const hash = createHash("sha256").update(scriptWithAssets);
  for (const file of ["index.html", "manifest.webmanifest", "manifest.es.webmanifest", "manifest.fr.webmanifest", "manifest.de.webmanifest"]) {
    hash.update(await readFile(join(directory, file)));
  }
  await writeFile(script, scriptWithAssets.replace("__CENTS_BUILD__", hash.digest("hex").slice(0, 20)));
}
