import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import {fileURLToPath} from "node:url";

export const projectDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
if (process.env.E2E_BACKEND !== undefined && process.env.E2E_BACKEND !== "rust") {
  throw new Error("Playwright solo admite el servidor Rust. Retira E2E_BACKEND del entorno.");
}

export const e2eDir = path.join(projectDir, ".e2e");
export const templatePrefix = `${process.env.E2E_AUTH_TEST_MODE === "1" ? "auth-" : ""}rust-`;

export function workerDatabase(apiPort) {
  const prefix = process.env.E2E_AUTH_TEST_MODE === "1" ? "auth-" : "";
  return path.join(e2eDir, `${prefix}worker-${apiPort}.sqlite3`);
}

export function isLinkOrJunction(target) {
  try {
    const stat = fs.lstatSync(target);
    return stat.isSymbolicLink() || Boolean(stat.isJunction?.());
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

export function nativeBinary(name, override) {
  const file = process.platform === "win32" ? `${name}.exe` : name;
  const directory = process.env.RUST_NATIVE_BIN_DIR;
  const target = path.resolve(projectDir, process.env.CARGO_TARGET_DIR || "backend-rust/target");
  const profiles = name === "backend-rust-server" ? ["release"] : ["release", "debug"];
  const candidates = override ? [override] : [
    ...(directory ? [path.resolve(directory, file)] : []),
    ...profiles.map(profile => path.join(target, profile, file)),
  ];
  const executable = candidates.find(value => path.isAbsolute(value) && fs.statSync(value, {throwIfNoEntry: false})?.isFile());
  if (!executable) throw new Error(`No se encontró ${name}. Compila el crate con --release o fija RUST_NATIVE_BIN_DIR.`);
  return executable;
}

export function seedDatabase(env) {
  const options = {cwd: projectDir, env, stdio: "inherit"};
  execFileSync(nativeBinary("ledger-sqlite-migrations"), [env.DATABASE_PATH], options);
  execFileSync(nativeBinary("backend-rust"), ["seed_e2e"], {
    ...options,
    env: {...env, APP_BASE_DIR: projectDir, DATABASE_ENGINE: "django.db.backends.sqlite3"},
  });
}
