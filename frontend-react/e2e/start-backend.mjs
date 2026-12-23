import {execFileSync, spawn, spawnSync} from "node:child_process";
import {randomBytes} from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {e2eDir, isLinkOrJunction, nativeBinary, projectDir, templatePrefix} from "./backend-tools.mjs";

const frontendDir = path.join(projectDir, "frontend-react");

function parseArgs(argv) {
  const index = argv.indexOf("--port");
  const port = index < 0 ? "" : argv[index + 1] ?? "";
  if (!/^\d+$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error("Uso: start-backend.mjs --port <1-65535>");
  }
  return port;
}

function copyDirectory(source, destination) {
  if (!fs.existsSync(source)) throw new Error(`No existe el MEDIA_ROOT de la semilla: ${source}`);
  fs.rmSync(destination, {recursive: true, force: true});
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  fs.cpSync(source, destination, {recursive: true});
}

function isolatedPath(value, name, kind) {
  if (!value || !path.isAbsolute(value)) throw new Error(`${name} debe ser una ruta absoluta bajo .e2e.`);
  const resolved = path.resolve(value);
  const relative = path.relative(e2eDir, resolved);
  if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) {
    throw new Error(`${name} debe apuntar dentro de ${e2eDir}.`);
  }
  if (isLinkOrJunction(e2eDir)) throw new Error(".e2e no puede ser un enlace simbólico o junction.");
  let current = e2eDir;
  const segments = relative.split(path.sep);
  for (const [index, segment] of segments.entries()) {
    current = path.join(current, segment);
    if (isLinkOrJunction(current)) throw new Error(`${name} no puede atravesar enlaces o junctions.`);
    if (!fs.existsSync(current)) continue;
    const stat = fs.lstatSync(current);
    const last = index === segments.length - 1;
    if (!last && !stat.isDirectory()) throw new Error(`${name} contiene un padre que no es directorio.`);
    if (last && kind === "file" && !stat.isFile()) throw new Error(`${name} debe ser un archivo regular.`);
    if (last && kind === "directory" && !stat.isDirectory()) throw new Error(`${name} debe ser un directorio.`);
  }
  return resolved;
}

function overlaps(first, second) {
  const relative = path.relative(first, second);
  return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
}

function publishSqliteCopy(source, destination, label) {
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = isolatedPath(`${destination}${suffix}`, `${label} (${suffix})`, "file");
    fs.rmSync(sidecar, {force: true});
  }
  fs.mkdirSync(path.dirname(destination), {recursive: true});
  const temporary = isolatedPath(`${destination}.${process.pid}.tmp`, `${label} temporal`, "file");
  fs.rmSync(temporary, {force: true});
  fs.copyFileSync(source, temporary);
  fs.renameSync(temporary, destination);
}

const port = parseArgs(process.argv.slice(2));
const token = process.env.E2E_BUILD_TOKEN;
const authMode = process.env.E2E_AUTH_TEST_MODE === "1" ? "1" : "0";
if (!token || !/^[A-Za-z0-9_-]{1,80}$/.test(token)) throw new Error("E2E_BUILD_TOKEN debe ser un identificador seguro de 1-80 caracteres.");
const templatePath = isolatedPath(path.join(e2eDir, `${templatePrefix}template-${token}.seed.sqlite3`), "fixture SQLite", "file");
const readyPath = isolatedPath(`${templatePath}.ready`, "marker del fixture", "file");
const templateMedia = isolatedPath(path.join(e2eDir, `${templatePrefix}media-template-${token}`), "medios de fixture", "directory");
const databasePath = isolatedPath(process.env.DATABASE_PATH, "DATABASE_PATH", "file");
const mediaRoot = isolatedPath(process.env.MEDIA_ROOT, "MEDIA_ROOT", "directory");
const seedDatabasePath = isolatedPath(process.env.E2E_SEED_DATABASE_PATH, "E2E_SEED_DATABASE_PATH", "file");
const frontendPort = Number(process.env.E2E_FRONTEND_PORT);
if (!Number.isInteger(frontendPort) || frontendPort < 1 || frontendPort > 65535) {
  throw new Error("E2E_FRONTEND_PORT debe ser un puerto válido para el trusted origin local.");
}
const server = nativeBinary("backend-rust-server", process.env.E2E_RUST_SERVER);
const rustCwd = isolatedPath(path.join(e2eDir, `backend-rust-${port}-${process.pid}`), "cwd Rust", "directory");
const backupDir = isolatedPath(path.join(e2eDir, `auth-backups-${port}`), "BACKUP_DIR", "directory");
const isolatedPaths = [templatePath, readyPath, templateMedia, databasePath, mediaRoot, seedDatabasePath, rustCwd, backupDir];
if (isolatedPaths.some((first, index) => isolatedPaths.slice(index + 1).some((second) => overlaps(first, second) || overlaps(second, first)))) {
  throw new Error("Las rutas E2E de fixture, base, medios, backup y cwd deben ser distintas y no solaparse.");
}
if (fs.existsSync(rustCwd)) throw new Error("El cwd temporal Rust ya existe; se rechaza para no reutilizar estado.");

fs.mkdirSync(e2eDir, {recursive: true});
if (!fs.existsSync(readyPath)) {
  execFileSync(process.execPath, ["e2e/prepare-backend.mjs"], {cwd: frontendDir, stdio: "inherit"});
}
if (
  !fs.existsSync(readyPath)
  || fs.readFileSync(readyPath, "utf8") !== `ready ${token}\n`
  || !fs.existsSync(templatePath)
  || !fs.existsSync(templateMedia)
) {
  throw new Error("No existe un fixture E2E completo y publicado antes del arranque del servidor.");
}
publishSqliteCopy(templatePath, databasePath, "DATABASE_PATH");
publishSqliteCopy(templatePath, seedDatabasePath, "E2E_SEED_DATABASE_PATH");
copyDirectory(templateMedia, mediaRoot);
fs.mkdirSync(rustCwd);

const runtimeNames = new Set(["PATH", "SYSTEMROOT", "WINDIR", "TEMP", "TMP"]);
const runtimeEnvironment = Object.fromEntries(Object.entries(process.env).filter(([name]) => runtimeNames.has(name.toUpperCase())));
const childEnvironment = {
  ...runtimeEnvironment,
  E2E_TEST_MODE: "1",
  E2E_AUTH_TEST_MODE: authMode,
  DATABASE_PATH: databasePath,
  DJANGO_SECRET_KEY: randomBytes(32).toString("hex"),
  DJANGO_DEBUG: "1",
  DJANGO_REQUIRE_AUTH: authMode,
  DJANGO_ALLOWED_HOSTS: "localhost,127.0.0.1",
  DJANGO_CSRF_TRUSTED_ORIGINS: `http://localhost:${frontendPort},http://127.0.0.1:${frontendPort}`,
  DJANGO_SESSION_COOKIE_NAME: "sessionid",
  DJANGO_CSRF_COOKIE_NAME: "csrftoken",
  DJANGO_SESSION_COOKIE_SAMESITE: "Lax",
  DJANGO_CSRF_COOKIE_SAMESITE: "Lax",
  DJANGO_SECURE_COOKIES: "0",
  DJANGO_CSRF_COOKIE_SECURE: "0",
  DJANGO_SECURE_SSL_REDIRECT: "0",
  MEDIA_ROOT: mediaRoot,
  BACKUP_DIR: backupDir,
  ENABLE_BANKING_APP_ID: "",
  ENABLE_BANKING_PRIVATE_KEY_PATH: "",
  ENABLE_BANKING_API_URL: "",
  ENABLE_BANKING_REDIRECT_URL: "",
  ENABLE_BANKING_RETURN_ORIGIN: "",
  LOCAL_LLM_URL: "",
  LOCAL_LLM_MODEL: "",
  HOST: "127.0.0.1",
  PORT: String(port),
};
const child = spawn(server, ["--host", "127.0.0.1", "--port", port, "--database", databasePath], {
  cwd: rustCwd,
  env: childEnvironment,
  // Stay in the Playwright server group so forced teardown also closes inherited pipes.
  stdio: "inherit",
  windowsHide: true,
});
const parentPid = process.ppid;
let parentShuttingDown = false;
let childExited = false;

const terminateChildTree = (signal = "SIGTERM") => {
  if (childExited || !child.pid) return;
  if (process.platform === "win32") {
    const result = spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (result.error || result.status !== 0) child.kill(signal);
    return;
  }
  child.kill(signal);
};

const forwardSignal = (signal) => {
  parentShuttingDown = true;
  terminateChildTree(signal);
};
process.on("SIGINT", () => forwardSignal("SIGINT"));
process.on("SIGTERM", () => forwardSignal("SIGTERM"));

const parentMonitor = setInterval(() => {
  try {
    process.kill(parentPid, 0);
  } catch {
    parentShuttingDown = true;
    terminateChildTree();
  }
}, 500);
parentMonitor.unref();
process.on("exit", () => terminateChildTree());

child.on("error", (error) => {
  console.error(`No se pudo iniciar el servidor Rust E2E:`, error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  childExited = true;
  clearInterval(parentMonitor);
  if (parentShuttingDown) {
    process.exit(0);
    return;
  }
  if (signal) {
    process.kill(process.pid, signal);
    return;
  }
  process.exit(code ?? 1);
});
