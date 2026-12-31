import {readdirSync, statSync} from "node:fs";

const frontend = new URL("../", import.meta.url);

function dumps() {
  const files = new Map();
  for (const name of readdirSync(frontend)) {
    if (!/^core(?:\.\d+)?$/.test(name)) continue;
    const stat = statSync(new URL(name, frontend), {bigint: true, throwIfNoEntry: false});
    if (stat?.isFile()) files.set(name, stat.ctimeNs);
  }
  return files;
}

// A WebKit subprocess can crash after its Playwright context has closed.
// Check metadata once per suite. Never read or attach process memory.
export default function checkCoreDumps() {
  if (process.platform !== "linux") return;
  const before = dumps();
  return () => {
    for (const [name, changed] of dumps()) {
      if (before.get(name) !== changed) {
        throw new Error(`New core dump during browser tests: ${name}. Inspect locally, do not upload it.`);
      }
    }
  };
}
