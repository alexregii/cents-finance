import fs from "node:fs";
import path from "node:path";
import {e2eDir, isLinkOrJunction, seedDatabase, templatePrefix} from "./backend-tools.mjs";

const token = process.env.E2E_BUILD_TOKEN;
if (!token || !/^[A-Za-z0-9_-]{1,80}$/.test(token)) throw new Error("E2E_BUILD_TOKEN debe ser un identificador seguro de 1-80 caracteres.");
const templatePath = path.join(e2eDir, `${templatePrefix}template-${token}.seed.sqlite3`);
const mediaRoot = path.join(e2eDir, `${templatePrefix}media-template-${token}`);
const readyPath = `${templatePath}.ready`;
const lockDir = path.join(e2eDir, `${templatePrefix}seed-${token}.lock`);

if (isLinkOrJunction(e2eDir)) throw new Error(".e2e no puede ser un enlace simbólico o junction.");
fs.mkdirSync(e2eDir, {recursive: true});

function isReady() {
  try {
    return (
      !isLinkOrJunction(templatePath)
      && !isLinkOrJunction(mediaRoot)
      && !isLinkOrJunction(readyPath)
      && fs.statSync(templatePath, {throwIfNoEntry: false})?.isFile()
      && fs.statSync(mediaRoot, {throwIfNoEntry: false})?.isDirectory()
      && fs.statSync(readyPath, {throwIfNoEntry: false})?.isFile()
      && fs.readFileSync(readyPath, "utf8") === `ready ${token}\n`
    );
  } catch (error) {
    if (error?.code === "ENOENT") return false;
    throw error;
  }
}

function ownerIsAlive() {
  try {
    const ownerPid = Number(fs.readFileSync(path.join(lockDir, "owner"), "utf8"));
    if (!Number.isInteger(ownerPid) || ownerPid < 1) return false;
    process.kill(ownerPid, 0);
    return true;
  } catch (error) {
    if (error?.code === "EPERM") return true;
    if (error?.code === "ENOENT") {
      try {
        return Date.now() - fs.statSync(lockDir).mtimeMs < 30_000;
      } catch {
        return false;
      }
    }
    return false;
  }
}

const deadline = Date.now() + 180_000;
while (true) {
  if (isReady()) process.exit(0);
  try {
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, "owner"), String(process.pid));
    break;
  } catch (error) {
    if (error?.code !== "EEXIST") throw error;
    if (isLinkOrJunction(lockDir)) throw new Error("El lock del fixture no puede ser un enlace o junction.");
    if (!ownerIsAlive()) fs.rmSync(lockDir, {recursive: true, force: true});
    if (Date.now() > deadline) throw new Error(`Timeout esperando el lock de fixture en ${lockDir}`);
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
  }
}

try {
  if (!isReady()) {
    if (isLinkOrJunction(templatePath) || isLinkOrJunction(mediaRoot) || isLinkOrJunction(readyPath)) {
      throw new Error("La plantilla E2E no puede contener enlaces o junctions.");
    }
    fs.rmSync(readyPath, {force: true});
    for (const suffix of ["", "-wal", "-shm", "-journal"]) {
      fs.rmSync(`${templatePath}${suffix}`, {force: true});
    }
    fs.rmSync(mediaRoot, {recursive: true, force: true});
    const seedEnv = {
      ...process.env,
      DATABASE_PATH: templatePath,
      MEDIA_ROOT: mediaRoot,
      E2E_TEST_MODE: "1",
    };

    seedDatabase(seedEnv);
    const markerTmp = `${readyPath}.${process.pid}.tmp`;
    fs.writeFileSync(markerTmp, `ready ${token}\n`);
    fs.renameSync(markerTmp, readyPath);
  }
} finally {
  fs.rmSync(lockDir, {recursive: true, force: true});
}
