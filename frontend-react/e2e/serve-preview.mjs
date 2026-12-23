import {execFileSync} from "node:child_process";
import {e2eDir, isLinkOrJunction} from "./backend-tools.mjs";
import {previewFingerprint} from "./preview-fingerprint.mjs";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import {fileURLToPath} from "node:url";

const frontendDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const viteBin = path.join(frontendDir, "node_modules", "vite", "bin", "vite.js");
const uiLabPreviewBuild = process.env.UI_LAB_PREVIEW_ONLY_BUILD === "1";

const MIME_TYPES = {
  ".css": "text/css; charset=utf-8",
  ".gif": "image/gif",
  ".html": "text/html; charset=utf-8",
  ".ico": "image/x-icon",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".ttf": "font/ttf",
  ".txt": "text/plain; charset=utf-8",
  ".wasm": "application/wasm",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

function parsePort(argv) {
  const index = argv.indexOf("--port");
  if (index === -1 || !argv[index + 1]) {
    throw new Error("Uso: serve-preview.mjs --port <puerto>");
  }
  return argv[index + 1];
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function acquireBuildLock(lockDir) {
  const deadline = Date.now() + 120_000;
  while (true) {
    try {
      fs.mkdirSync(lockDir);
      return;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      try {
        const stat = fs.statSync(lockDir);
        if (Date.now() - stat.mtimeMs > 120_000) {
          fs.rmSync(lockDir, {recursive: true, force: true});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() > deadline) {
        throw new Error(`Timeout esperando el lock de build en ${lockDir}`);
      }
      sleepMs(50);
    }
  }
}

function ensureBuiltSnapshot() {
  if (isLinkOrJunction(e2eDir)) throw new Error(".e2e no puede ser un enlace simbólico o junction.");
  fs.mkdirSync(e2eDir, {recursive: true});
  const key = previewFingerprint(frontendDir);
  const snapshotDir = path.join(e2eDir, `vite-dist-${key}`);
  const entry = uiLabPreviewBuild ? "ui-lab.html" : "index.html";
  const ready = () => !isLinkOrJunction(snapshotDir) && fs.existsSync(path.join(snapshotDir, entry));
  if (ready()) return snapshotDir;

  const lockDir = path.join(e2eDir, "vite-build.lock");
  acquireBuildLock(lockDir);
  try {
    if (ready()) return snapshotDir;
    // Publish only complete builds. Concurrent workers and the production build never share dist/.
    const temporary = fs.mkdtempSync(path.join(e2eDir, "vite-building-"));
    try {
      execFileSync(process.execPath, [viteBin, "build", "--config", "vite.config.ts", "--outDir", temporary, "--emptyOutDir"], {
        cwd: frontendDir,
        env: process.env,
        stdio: "inherit",
      });
      if (!fs.existsSync(path.join(temporary, entry))) throw new Error(`El build no generó la entrada de preview esperada: ${entry}`);
      if (previewFingerprint(frontendDir) !== key) throw new Error("El frontend cambió durante el build. Repite la prueba.");
      fs.renameSync(temporary, snapshotDir);
    } finally {
      fs.rmSync(temporary, {recursive: true, force: true});
    }
    return snapshotDir;
  } finally {
    fs.rmSync(lockDir, {recursive: true, force: true});
  }
}

const args = process.argv.slice(2);
if (args.includes("--prepare-only")) {
  ensureBuiltSnapshot();
  process.exit(0);
}

const port = Number(parsePort(args));
const distDir = ensureBuiltSnapshot();

const apiTarget = new URL(process.env.VITE_API_TARGET || "http://127.0.0.1:8000");

function shouldProxy(pathname) {
  return (
    pathname === "/api" ||
    pathname.startsWith("/api/") ||
    pathname.startsWith("/health/") ||
    pathname === "/adjuntos" ||
    pathname.startsWith("/adjuntos/") ||
    pathname === "/exportar" ||
    pathname.startsWith("/exportar/")
  );
}

function resolveStaticFile(pathname) {
  let decodedPath;
  try {
    decodedPath = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const relative = decodedPath === "/" ? "index.html" : decodedPath.replace(/^\/+/, "");
  const candidate = path.resolve(distDir, relative);
  if (candidate !== distDir && !candidate.startsWith(distDir + path.sep)) {
    return null;
  }
  try {
    const stat = fs.statSync(candidate);
    if (stat.isFile()) return {filePath: candidate, size: stat.size, isAsset: decodedPath.startsWith("/assets/")};
    if (stat.isDirectory()) {
      const indexCandidate = path.join(candidate, "index.html");
      const indexStat = fs.statSync(indexCandidate);
      if (indexStat.isFile()) return {filePath: indexCandidate, size: indexStat.size, isAsset: false};
    }
  } catch {
    // Fall through to SPA index fallback for extensionless routes.
  }
  if (!path.extname(decodedPath)) {
    const fallback = path.join(distDir, "index.html");
    try {
      const fallbackStat = fs.statSync(fallback);
      if (fallbackStat.isFile()) return {filePath: fallback, size: fallbackStat.size, isAsset: false};
    } catch {
      // UI Lab-only snapshots intentionally do not contain index.html.
    }
  }
  return undefined;
}

const server = http.createServer((req, res) => {
  const requestUrl = new URL(req.url || "/", `http://127.0.0.1:${port}`);
  if (shouldProxy(requestUrl.pathname)) {
    const proxyReq = http.request(
      {
        hostname: apiTarget.hostname,
        port: apiTarget.port,
        path: `${requestUrl.pathname}${requestUrl.search}`,
        method: req.method,
        headers: req.headers,
      },
      (proxyRes) => {
        if (res.writableEnded || res.destroyed) {
          proxyRes.resume();
          return;
        }
        res.writeHead(proxyRes.statusCode ?? 502, proxyRes.headers);
        proxyRes.on("error", () => {
          if (!res.destroyed) res.destroy();
        });
        proxyRes.pipe(res);
      },
    );
    proxyReq.on("error", (error) => {
      if (!res.headersSent) res.writeHead(502, {"Content-Type": "text/plain; charset=utf-8"});
      if (!res.writableEnded) res.end(`Upstream proxy error: ${error.message}`);
    });
    req.on("error", () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });
    res.on("close", () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });
    res.on("error", () => {
      if (!proxyReq.destroyed) proxyReq.destroy();
    });
    req.pipe(proxyReq);
    return;
  }

  if (req.method !== "GET" && req.method !== "HEAD") {
    res.writeHead(405, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Method Not Allowed");
    return;
  }

  const resolved = resolveStaticFile(requestUrl.pathname);
  if (resolved === null) {
    res.writeHead(403, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Forbidden");
    return;
  }
  if (!resolved) {
    res.writeHead(404, {"Content-Type": "text/plain; charset=utf-8"});
    res.end("Not Found");
    return;
  }

  const ext = path.extname(resolved.filePath).toLowerCase();
  const headers = {
    "Content-Type": MIME_TYPES[ext] || "application/octet-stream",
    "Content-Length": String(resolved.size),
    "Cache-Control": resolved.isAsset ? "public, max-age=31536000, immutable" : "no-cache",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") {
    res.end();
    return;
  }
  const stream = fs.createReadStream(resolved.filePath);
  stream.on("error", () => {
    if (!res.destroyed) res.destroy();
  });
  res.on("close", () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.pipe(res);
});

server.on("clientError", (_error, socket) => {
  if (socket.writable && !socket.destroyed) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
  }
});

server.listen(port, "127.0.0.1", () => {
  console.log(`Preview E2E listo en http://127.0.0.1:${port}`);
});

const shutdown = () => {
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
