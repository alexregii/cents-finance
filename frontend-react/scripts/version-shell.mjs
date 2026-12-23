import {createHash} from "node:crypto";
import {readFile, writeFile} from "node:fs/promises";
import {join} from "node:path";

// A worker update requires different script bytes. Keep the previous cache
// available to open tabs until the new worker activates.
export async function versionShell(directory) {
  const script = join(directory, "sw.js");
  const source = await readFile(script, "utf8");
  if (!source.includes("__CENTS_BUILD__")) throw new Error("Missing service worker version marker");
  const hash = createHash("sha256").update(source);
  for (const file of ["index.html", "manifest.webmanifest", "manifest.es.webmanifest"]) {
    hash.update(await readFile(join(directory, file)));
  }
  await writeFile(script, source.replace("__CENTS_BUILD__", hash.digest("hex").slice(0, 20)));
}
