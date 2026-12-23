// @vitest-environment node
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {expect, it, vi} from "vitest";
import {workerDatabase} from "../e2e/backend-tools.mjs";
import {previewFingerprint} from "../e2e/preview-fingerprint.mjs";

it("keeps workers and authentication fixtures distinct and rejects obsolete runtimes", () => {
  try {
    vi.stubEnv("E2E_AUTH_TEST_MODE", "0");
    const plain = workerDatabase(21000);
    expect(workerDatabase(21001)).not.toBe(plain);
    vi.stubEnv("E2E_AUTH_TEST_MODE", "1");
    expect(workerDatabase(21000)).not.toBe(plain);
  } finally {
    vi.unstubAllEnvs();
  }
  const rejected = spawnSync(process.execPath, ["e2e/prepare-backend.mjs"], {
    env: {E2E_BACKEND: "django"}, encoding: "utf8",
  });
  expect(rejected.status).toBe(1);
  expect(rejected.stderr).toContain("solo admite el servidor Rust");
});

it("reuses identical frontend builds across workers but invalidates changed build inputs", () => {
  const root = mkdtempSync(join(tmpdir(), "e2e-preview-"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "public"));
    const base = previewFingerprint(root, {});
    expect(previewFingerprint(root, {VITE_API_TARGET: "http://127.0.0.1:21000", E2E_BUILD_TOKEN: "other"})).toBe(base);
    expect(previewFingerprint(root, {UI_LAB_PREVIEW_ONLY_BUILD: "1"})).not.toBe(base);
    expect(previewFingerprint(root, {VITE_MOBILE_REVIEW_PREVIEW: "true"})).not.toBe(base);
    for (const file of ["src/main.tsx", "public/sw.js", "index.html", "vite.config.ts", "package-lock.json"]) {
      const input = join(root, file);
      writeFileSync(input, "one");
      const first = previewFingerprint(root, {});
      expect(first).not.toBe(base);
      writeFileSync(input, "two");
      expect(previewFingerprint(root, {})).not.toBe(first);
      rmSync(input);
      expect(previewFingerprint(root, {})).toBe(base);
    }
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
