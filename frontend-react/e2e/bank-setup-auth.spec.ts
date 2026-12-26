import {execFileSync} from "node:child_process";
import {once} from "node:events";
import {request} from "node:http";
import {createServer} from "node:https";
import {expect, test} from "./helpers";
import {withStandaloneLedger} from "./standaloneFixture";
import {fr} from "../src/shared/i18n/fr";

// The temporary localhost proxy uses a self-signed certificate. No external requests are allowed.
test.use({ignoreHTTPSErrors: true});

test("reopening bank setup recovers the same public certificate, never the entered credentials · fr", async ({page}, testInfo) => {
  testInfo.setTimeout(60_000);
  const localPem = execFileSync("openssl", [
    "req", "-config", "/dev/null", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
    "-subj", "/CN=localhost", "-keyout", "-", "-out", "-",
  ], {stdio: ["ignore", "pipe", "pipe"]});
  let port = "";
  const proxy = createServer({cert: localPem, key: localPem}, (req, res) => {
    if (!port) return res.writeHead(503).end();
    const upstream = request({
      hostname: "127.0.0.1", port, path: req.url, method: req.method,
      headers: {...req.headers, "x-forwarded-proto": "https"},
    }, reply => {
      res.writeHead(reply.statusCode!, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    req.pipe(upstream);
  });
  proxy.listen(0, "127.0.0.1");
  try {
    await once(proxy, "listening");
    const address = proxy.address();
    if (!address || typeof address === "string") throw new Error("Missing HTTPS fixture port");
    const origin = "https://localhost:" + address.port;
    await withStandaloneLedger(testInfo, {httpsPort: address.port}, async backend => {
      port = new URL(backend).port;
      await page.setViewportSize({width: 360, height: 800});
      await page.addInitScript(() => localStorage.setItem("app.locale.v1", "fr"));
      const writes: string[] = [];
      await page.route("**/*", route => {
        const {origin: base, pathname} = new URL(route.request().url());
        if (base !== origin) return route.abort();
        if (pathname === "/api/bank-connect/setup/" && route.request().method() === "POST") {
          writes.push(route.request().postDataJSON().action);
          if (writes.at(-1) !== "prepare") return route.abort();
        }
        return route.continue();
      });
      await page.goto(origin + "/?tab=accounts");
      await page.getByLabel(fr["auth.username"], {exact: true}).fill("e2e-operator");
      const login = page.getByLabel(fr["auth.password"], {exact: true});
      await login.fill("E2E-only-test-password-2026!");
      await login.press("Enter");
      const open = page.getByRole("button", {name: fr["bankSetup.begin"]});
      await open.click();
      await page.getByRole("button", {name: fr["bankSetup.prepare"]}).click();
      const dialog = page.getByRole("dialog");
      const link = dialog.getByRole("link", {name: fr["bankSetup.download"]});
      await expect(link).toBeVisible();
      const certificate = await link.getAttribute("href");
      expect(decodeURIComponent(certificate!)).toContain("-----BEGIN CERTIFICATE-----");
      expect(decodeURIComponent(certificate!)).not.toContain("PRIVATE KEY");
      await expect(dialog.locator("textarea")).toHaveValue(origin + "/bancos/enable-banking/callback/");
      await dialog.getByRole("button", {name: fr["bankSetup.registered"]}).click();
      const id = dialog.getByLabel(fr["bankSetup.id"], {exact: true});
      const password = dialog.getByLabel(fr["bankSetup.password"], {exact: true});
      await id.fill("fixture-registration");
      await password.fill("not-a-real-password");
      const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
      expect(storage).not.toMatch(/fixture-registration|not-a-real-password|PRIVATE KEY/);
      await page.reload();
      await open.click();
      await expect(dialog).toContainText(fr["bankSetup.resume"]);
      await expect(link).toHaveAttribute("href", certificate!);
      await expect(dialog.getByRole("heading", {name: fr["bankSetup.register"]})).toBeFocused();
      expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
      await dialog.getByRole("button", {name: fr["bankSetup.registered"]}).click();
      await expect(id).toHaveValue("");
      await expect(password).toHaveValue("");
      expect(writes).toEqual(["prepare"]);
    });
  } finally {
    proxy.closeAllConnections();
    proxy.close();
  }
});
