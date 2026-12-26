// Exercise the real standalone server with a private copy of the E2E fixture.
// Never point these checks at a running installation or an operator's ledger.
import {execFileSync, spawn} from "node:child_process";
import {generateKeyPairSync, randomBytes} from "node:crypto";
import {once} from "node:events";
import {copyFileSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import path from "node:path";
import {createInterface} from "node:readline";
import {DatabaseSync} from "node:sqlite";
import type {TestInfo} from "playwright/test";
import {e2eDir, nativeBinary, projectDir, workerDatabase} from "./backend-tools.mjs";
import {previewFingerprint} from "./preview-fingerprint.mjs";
import {e2eApiPort} from "./helpers";

type Initial = "empty" | "owner" | {simulatedBankPort: number} | {httpsPort: number};

export async function withStandaloneLedger(testInfo: TestInfo, initial: Initial, run: (origin: string) => Promise<void>) {
  if (process.env.E2E_AUTH_TEST_MODE !== "1") throw new Error("Requires the disposable auth fixture");
  const directory = mkdtempSync(path.join(e2eDir, "standalone-owner-"));
  try {
    const database = path.join(directory, "ledger.sqlite3");
    const bankEnv: Record<string, string> = {};
    if (initial === "empty") {
      execFileSync(nativeBinary("ledger-sqlite-migrations"), [database], {
        cwd: directory, env: {PATH: process.env.PATH, SYSTEMROOT: process.env.SYSTEMROOT},
      });
    } else {
      copyFileSync(workerDatabase(e2eApiPort(testInfo)).replace(/\.sqlite3$/, ".seed.sqlite3"), database);
      const db = new DatabaseSync(database);
      try {
        const fixture = db.prepare("UPDATE auth_user SET is_superuser=1 WHERE id=1 AND username='e2e-operator'").run();
        if (fixture.changes !== 1) throw new Error("Missing synthetic owner");
        if (typeof initial === "object" && "simulatedBankPort" in initial) {
          const renewal = db.prepare("UPDATE ledger_bankconnection SET status='needs_reconnect' WHERE id=1 AND session_id='bank-e2e'").run();
          if (renewal.changes !== 1) throw new Error("Missing synthetic bank connection");
          const file = path.join(directory, "test-only.pem");
          const {privateKey} = generateKeyPairSync("rsa", {modulusLength: 2048});
          writeFileSync(file, privateKey.export({type: "pkcs8", format: "pem"}), {mode: 0o600});
          bankEnv.ENABLE_BANKING_APP_ID = "e2e-only";
          bankEnv.ENABLE_BANKING_API_URL = "http://127.0.0.1:" + initial.simulatedBankPort;
          bankEnv.ENABLE_BANKING_REDIRECT_URL = "http://127.0.0.1/unused";
          bankEnv.ENABLE_BANKING_PRIVATE_KEY_PATH = file;
        }
      } finally {
        db.close();
      }
    }

    const https = typeof initial === "object" && "httpsPort" in initial;
    const key = previewFingerprint(path.join(projectDir, "frontend-react"));
    const server = spawn(nativeBinary("backend-rust-server", process.env.E2E_RUST_SERVER),
      ["--host", "127.0.0.1", "--port", "0", "--database", database], {
        cwd: directory,
        stdio: ["ignore", "pipe", "inherit"],
        env: {
          PATH: process.env.PATH,
          SYSTEMROOT: process.env.SYSTEMROOT,
          CENTS_STANDALONE: "1",
          APP_BASE_DIR: directory,
          APP_STATIC_DIR: path.join(e2eDir, "vite-dist-" + key),
          DJANGO_SECRET_KEY: randomBytes(32).toString("hex"),
          DJANGO_ALLOWED_HOSTS: "localhost",
          APP_ORIGIN: https ? "https://localhost:" + initial.httpsPort : undefined,
          DJANGO_SECURE_COOKIES: https ? "1" : "0",
          DJANGO_CSRF_COOKIE_SECURE: https ? "1" : "0",
          DJANGO_SECURE_SSL_REDIRECT: "0",
          ...bankEnv,
        },
      });
    const closed = once(server, "close");
    try {
      const lines = createInterface({input: server.stdout});
      const [address] = await Promise.race([
        once(lines, "line"),
        closed.then(() => { throw new Error("Standalone fixture stopped before announcing its port"); }),
      ]);
      if (!/^127\.0\.0\.1:\d+$/.test(address)) throw new Error("Invalid standalone fixture address");
      await run(address.replace("127.0.0.1", "http://localhost"));
    } finally {
      server.kill();
      await closed;
    }
  } finally {
    rmSync(directory, {force: true, recursive: true});
  }
}
