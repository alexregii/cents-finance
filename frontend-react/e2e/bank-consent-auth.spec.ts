import {once} from "node:events";
import {createServer} from "node:http";
import type {Connection} from "../src/shared/model/accounts";
import {expect, test} from "./helpers";
import {withStandaloneLedger} from "./standaloneFixture";
import {es} from "../src/shared/i18n/es";

// Only the provider is simulated. Rust signs the state, exchanges the code,
// writes the account links and builds the redirects consumed by the browser.
test("authorization, cancellation and repeated renewal preserve the right accounts", async ({page}, testInfo) => {
  testInfo.setTimeout(75_000);
  const consent = "https://consent.example.invalid/approve";
  const original = {country: "ES", name: "Banco E2E"};
  const another = {country: "ES", name: "Ficticio E2E"};
  const until = new Date(Math.floor(Date.now() / 1000) * 1000 + 60 * 86400000).toISOString();
  const exchange: string[] = [];
  const unexpected: string[] = [];
  let state = "";
  const provider = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    const reply = (value: object) => res.end(JSON.stringify(value));
    if (req.url === "/application") return reply({active: true, countries: ["ES"], services: ["AIS"]});
    if (req.url === "/aspsps?country=ES&service=AIS&psu_type=personal") {
      return reply({aspsps: [another, original].map(bank => ({...bank, psu_types: ["personal"], maximum_consent_validity: 90 * 86400}))});
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/auth" && req.method === "POST") {
      state = JSON.parse(body).state;
      return reply({url: consent});
    }
    if (req.url === "/sessions" && req.method === "POST") {
      const {code} = JSON.parse(body);
      exchange.push(code);
      const renew = code === "fixture-renewal";
      return reply({session_id: renew ? "renewed-session" : "added-session", aspsp: renew ? original : another,
        access: {valid_until: until}, accounts: renew ? [{uid: "account-e2e", currency: "EUR"}] : [
          {uid: "second-e2e", currency: "EUR", name: "Cuenta adicional"},
          {uid: "excluded-e2e", currency: "USD"}, {currency: "EUR"},
        ]});
    }
    if (req.url === "/sessions/bank-e2e" && req.method === "GET") return reply({accounts_data: [{uid: "account-e2e"}]});
    unexpected.push(req.method + " " + req.url);
    res.statusCode = 400;
    reply({});
  });
  provider.listen(0, "127.0.0.1");
  try {
    await once(provider, "listening");
    const address = provider.address();
    if (!address || typeof address === "string") throw new Error("Missing simulated bank port");
    await page.route(consent, route => route.fulfill({contentType: "text/html", body: "<title>Simulated consent</title>"}));
    await page.setViewportSize({width: 375, height: 812});
    await withStandaloneLedger(testInfo, {simulatedBankPort: address.port}, async origin => {
      const signIn = async () => {
        await page.getByLabel("Usuario", {exact: true}).fill("e2e-operator");
        const password = page.getByLabel("Contraseña", {exact: true});
        await password.fill("E2E-only-test-password-2026!");
        await password.press("Enter");
        await expect(page.locator(".accounts-view")).toBeVisible();
      };
      const connections = async (): Promise<Connection[]> => {
        const response = await page.request.get(origin + "/api/bootstrap/");
        expect(response.ok()).toBe(true);
        return (await response.json()).connections;
      };
      const approve = async (result: string) => {
        await expect(page).toHaveURL(consent);
        expect(state).toBeTruthy();
        const callback = origin + "/bancos/enable-banking/callback/?state=" + encodeURIComponent(state) + "&" + result;
        state = "";
        await page.goto(callback);
        return callback;
      };
      const notice = page.locator(".accounts-return");
      const reconnect = page.getByRole("button", {name: es["accounts.reconnect"], exact: true});
      await page.goto(origin + "/?tab=accounts");
      await signIn();
      const before = await connections();
      expect(before).toHaveLength(1);
      const account = before[0].accounts[0].id;
      await reconnect.click();
      await approve("error=access_denied");
      await expect(notice).toContainText(es["accounts.return.cancelled"]);
      expect(exchange).toEqual([]);
      expect(await connections()).toEqual(before);

      await reconnect.click();
      const renewed = await approve("code=fixture-renewal");
      await expect(notice).toContainText(es["accounts.return.reconnected"]);
      await expect(page).toHaveURL(origin + "/?tab=accounts");
      const after = await connections();
      expect(after).toMatchObject([{id: before[0].id, status: "authorized", accounts: [{id: account}]}]);
      expect(Date.parse(after[0].authorized_until)).toBe(Date.parse(until));
      await page.goto(renewed);
      await expect(notice).toContainText(es["accounts.return.changed"]);
      expect(exchange).toEqual(["fixture-renewal"]);

      await page.getByRole("button", {name: es["accounts.connectAnotherBank"]}).click();
      await page.getByRole("dialog").getByRole("combobox", {name: es["accounts.bank"], exact: true}).selectOption(another.name);
      await page.getByRole("button", {name: es["accounts.authorizeBank"]}).click();
      await expect(page).toHaveURL(consent);
      await page.context().clearCookies();
      await approve("code=fixture-new");
      await expect(notice).toHaveCount(0);
      await signIn();
      const destination = notice.getByRole("combobox", {name: "Cuenta adicional"});
      const confirm = notice.getByRole("button", {name: es["accounts.choice.confirm"]});
      await expect(destination).toHaveValue("");
      await expect(confirm).toBeDisabled();
      await expect(page).toHaveURL(origin + "/?tab=accounts");
      expect(await connections()).toHaveLength(1);
      await page.reload();
      await expect(destination).toHaveValue("");
      await expect(destination.locator("option")).toHaveText([es["accounts.choice.select"], es["accounts.choice.new"], "Ahorro E2E"]);
      await destination.selectOption({label: "Ahorro E2E"});
      await confirm.click();
      await expect(notice).toContainText(es["accounts.return.connected"]);
      await expect(notice).toContainText("1 de 3");
      await expect(notice).toContainText(es["accounts.return.skippedOther"].replace("{count}", "1"));
      await expect(notice).toContainText(es["accounts.return.skippedCurrency"].replace("{count}", "1"));
      await expect(page).toHaveURL(origin + "/?tab=accounts");
      await page.reload();
      await expect(page.locator(".accounts-view")).toBeVisible();
      await expect(notice).toHaveCount(0);
      const final = await connections();
      expect(final).toHaveLength(2);
      expect(final.find(bank => bank.id === before[0].id)?.accounts.map(({id}) => id)).toEqual([account]);
      expect(final.find(bank => bank.bank_name === another.name)?.accounts.map(({id}) => id)).toEqual([2]);
      expect(exchange).toEqual(["fixture-renewal", "fixture-new"]);
      expect(unexpected).toEqual([]);
    });
  } finally {
    provider.closeAllConnections();
    provider.close();
  }
});
