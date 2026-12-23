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
    for (const name of ["manifest.webmanifest", "manifest.es.webmanifest"]) await writeFile(join(directory, name), "{}");
    const first = await build("one");
    expect(first).toMatch(/^[a-f0-9]{20}$/);
    expect(await build("one")).toBe(first);
    expect(await build("two")).not.toBe(first);
  } finally {
    await rm(directory, {recursive: true, force: true});
  }
});
