import {createHash} from "node:crypto";
import fs from "node:fs";
import path from "node:path";

// VITE_API_TARGET varies by worker and only controls the local HTTP proxy.
export function previewFingerprint(root, env = process.env) {
  const hash = createHash("sha256");
  const variables = Object.keys(env).filter(name => (
    (name.startsWith("VITE_") && name !== "VITE_API_TARGET") || name === "NODE_ENV" || name === "UI_LAB_PREVIEW_ONLY_BUILD"
  )).sort().map(name => [name, env[name]]);
  hash.update(JSON.stringify([process.version, process.platform, process.arch, variables]));
  const inputs = [
    "index.html", "ui-lab.html", "vite.config.ts", "tsconfig.json", "tsconfig.node.json",
    "scripts/version-shell.mjs", "package.json", "package-lock.json", "node_modules/.package-lock.json",
    ...["src", "public"].flatMap(directory => fs.readdirSync(path.join(root, directory), {recursive: true})
      .map(file => path.join(directory, file))),
  ];
  for (const input of inputs.sort()) {
    const file = path.join(root, input);
    const stat = fs.statSync(file, {throwIfNoEntry: false});
    if (stat?.isFile()) hash.update(JSON.stringify([input, stat.size])).update(fs.readFileSync(file));
  }
  // With local dotenv overrides avoid cross-run reuse and never read private settings here.
  for (const name of [".env", ".env.local", ".env.production", ".env.production.local"]) {
    const stat = fs.statSync(path.join(root, name), {throwIfNoEntry: false});
    if (stat) hash.update(JSON.stringify([name, stat.mtimeMs, stat.size, env.E2E_BUILD_TOKEN]));
  }
  return hash.digest("hex");
}
