import {StrictMode} from "react";
import {act, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {AccountsView} from "../features/accounts/AccountsView";
import {accountsApi} from "../features/accounts/api";
import {ReviewView} from "../features/review/ReviewView";
import {reviewApi} from "../features/review/api";
import {bankingApi} from "../shared/api/banking";
import {importsApi} from "../shared/api/imports";
import {setLocale} from "../shared/i18n/locale";
import {navigateRoute, parseRoute, useRouteKey} from "../shared/lib/navigation";
import type {Connection} from "../shared/model/accounts";
import {createAccountAndCategory} from "../test-fixtures/catalog";
import {deferred} from "../test-fixtures/async";

const {account} = createAccountAndCategory();
const connection: Connection = {
  id: 8, accounts: [account], bank_name: "Prueba", bank_country: "ES", authorized_until: "2099-12-01",
  status: "authorized", status_display: "", sync_status: "idle", sync_status_display: "", can_sync: true,
  last_synced_at: "", last_synced_at_display: "", sync_started_at: "", sync_started_at_display: "", last_error: "",
};
const props = {
  accounts: [account], connections: [connection], bankingConfigured: true, pendingBankReviewCount: 0,
  onOpenReview: vi.fn(), refresh: vi.fn(async () => undefined),
};
const counts = "bank_linked=1&bank_skipped_currency=1&bank_skipped_other=0";
const connected = "bank_notice=connected&bank_result=connected";
const visit = (query: string) => window.history.replaceState({custom: true}, "", `/?tab=accounts&${query}`);

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.history.replaceState({}, "", "/");
});

describe("Bank return to Accounts", () => {
  it("announces the partial result once, preserving context, focus and history across a language change and reload", () => {
    visit(`source=one&${connected}&${counts}&bank_message=USD&source=two#bank-connections`);
    const replace = vi.spyOn(history, "replaceState");
    const view = render(<StrictMode><AccountsView {...props} /></StrictMode>);
    const notice = screen.getByRole("status");
    expect(notice).toHaveFocus();
    expect(notice).toHaveTextContent("Cuenta bancaria conectada. La sincronización está en cola.");
    expect(notice).toHaveTextContent("1 de 2");
    expect(notice).toHaveTextContent("Cuentas en otras divisas sin vincular: 1");
    expect(notice).not.toHaveTextContent(/USD|sincronizada|sin datos suficientes/i);
    expect(location.search + location.hash).toBe("?tab=accounts&source=one&source=two#bank-connections");
    expect(history.state).toEqual({custom: true});
    const csv = screen.getByRole("button", {name: "Importar CSV en euros"});
    csv.focus();
    act(() => {setLocale("en", {persist: false});});
    expect(screen.getByRole("status")).toBe(notice);
    expect(notice).toHaveTextContent("Bank account connected. Sync is queued.");
    expect(notice).toHaveTextContent("1 of 2");
    expect(notice).toHaveTextContent("Accounts in other currencies left unlinked: 1");
    expect(screen.getByRole("button", {name: "Import a CSV in euros"})).toHaveFocus();
    view.unmount();
    render(<AccountsView {...props} />);
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getByRole("region", {name: "Connected banking"})).toHaveFocus();
    expect(replace).toHaveBeenCalledOnce();
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it("distinguishes accounts with insufficient details from non-euro accounts", () => {
    visit(`${connected}&bank_linked=2&bank_skipped_currency=0&bank_skipped_other=3`);
    render(<AccountsView {...props} />);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("2 de 5");
    expect(notice).toHaveTextContent("Cuentas sin datos suficientes para vincularlas: 3");
    expect(notice).not.toHaveTextContent("otras divisas");
  });

  it("keeps renewal separate from sync and relies on the server for expiry, even without reported exclusions", () => {
    visit("bank_notice=reconnected&bank_result=reconnected&bank_linked=2&bank_skipped_currency=0&bank_skipped_other=0&bank_message=2035");
    render(<AccountsView {...props} />);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("Permiso renovado. La sincronización está en cola.");
    expect(notice).toHaveTextContent("2 de 2");
    expect(notice).toHaveTextContent("Si falta una cuenta");
    expect(notice).not.toHaveTextContent(/otras divisas|sin datos suficientes|2035/);
    expect(screen.getByText(/Autorización hasta .*2099/)).toBeVisible();
    expect(screen.getByRole("button", {name: "Importar CSV en euros"})).toBeEnabled();
  });

  it("keeps the original account detail and fragment available with a legacy notice", async () => {
    vi.spyOn(accountsApi, "accountDetail").mockResolvedValue({
      account, connection, recent: [], latest_reconciliation: null,
      period: {start: "2026-07-01", end: "2026-07-31", income: 0, expense: 0},
    });
    visit("account=1&bank_notice=reconnected&bank_message=URL-EXTERNA#detalle");
    const view = render(<AccountsView {...props} />);
    expect(await screen.findByRole("heading", {name: account.name})).toBeVisible();
    expect(location.search + location.hash).toBe("?tab=accounts&account=1#detalle");
    expect(screen.getByText(/^Permiso renovado/)).toBeVisible();
    expect(document.body).not.toHaveTextContent("URL-EXTERNA");
    expect(screen.getByRole("button", {name: "Importar CSV en euros"})).toBeVisible();
    view.rerender(<AccountsView {...props} routeKey="/?tab=accounts" />);
    expect(screen.queryByText(/^Permiso renovado/)).toBeNull();
    expect(screen.getByRole("button", {name: "Abrir detalle de Cuenta diaria"})).toHaveFocus();
  });

  it("removes stray counters without announcing a result", () => {
    visit(counts);
    render(<AccountsView {...props} />);
    expect(location.search).toBe("?tab=accounts");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it.each([
    "bank_linked=1", counts + "&bank_skipped_other=0", counts.replace("linked=1", "linked=0"),
    counts.replace("currency=1", "currency=-1"), counts.replace("currency=1", "currency=1.5"),
    counts.replace("currency=1", "currency=1e2"), counts.replace("currency=1", "currency=9999"),
    counts.replace("currency=1", "currency=9007199254740993"),
  ])("omits all count details for an invalid or incomplete set (%s)", (query) => {
    visit(`${connected}&${query}`);
    render(<AccountsView {...props} />);
    const notice = screen.getByRole("status");
    expect(notice).toHaveTextContent("La sincronización está en cola.");
    expect(notice).not.toHaveTextContent(/Cuentas vinculadas|otras divisas|sin datos suficientes|NaN/);
    expect(location.search).toBe("?tab=accounts");
  });

  it.each([
    ["cancelled", "La autorización no se completó."],
    ["invalid", "No se pudo verificar la respuesta del banco."],
    ["empty", "El banco no ha enviado ninguna cuenta. Desconocemos el motivo."],
    ["currency", "El banco solo ha enviado cuentas en otras divisas."],
    ["unidentified", "El banco no ha enviado identificadores suficientes"],
    ["duplicate", "datos repetidos o ya vinculados"],
    ["changed", "Los datos recibidos no coinciden con la conexión solicitada."],
    ["failed", "No se pudo completar la conexión bancaria."],
  ])("explains %s without trusting the message or counts", (result, expected) => {
    visit(`bank_notice=error&bank_result=${result}&bank_message=URL-EXTERNA&${counts}`);
    render(<AccountsView {...props} />);
    const alert = screen.getByRole("alert");
    expect(alert).toHaveFocus();
    expect(alert).toHaveTextContent(expected);
    expect(alert).not.toHaveTextContent(/URL-EXTERNA|1 de 2|USD|en cola/);
    if (result !== "currency") expect(alert).not.toHaveTextContent("otras divisas");
    if (["empty", "currency", "unidentified", "changed", "failed"].includes(result)) {
      expect(screen.getByRole("button", {name: "Importar CSV en euros"})).toBeEnabled();
    }
    expect(location.search).toBe("?tab=accounts");
  });

  it.each(["bank_notice=error", "bank_notice=error&bank_result=constructor", "bank_notice=error&bank_result=connected",
    "bank_notice=connected&bank_result=queue_failed", connected + "&bank_result=connected", connected + "&bank_notice=error"])(
    "falls back safely for old, conflicting or unknown errors (%s)", (query) => {
      visit(`${query}&bank_message=URL-EXTERNA`);
      render(<AccountsView {...props} />);
      expect(screen.getByRole("alert")).toHaveTextContent("No se pudo completar la conexión bancaria.");
      expect(document.body).not.toHaveTextContent(/URL-EXTERNA|en cola|autorización se ha guardado/);
    });

  it.each(["bank_result=queue_failed", "bank_message=La autorización se completó, pero no se pudo iniciar la sincronización. Revisa Cuentas y vuelve a intentarlo."])(
    "retries only on request, once, against the server connection (%s)", async (query) => {
      const request = deferred<void>();
      const sync = vi.spyOn(bankingApi, "syncBank").mockReturnValue(request.promise);
      visit(`bank_notice=error&${query}`);
      render(<AccountsView {...props} />);
      expect(screen.getByRole("alert")).toHaveTextContent("La autorización se ha guardado, pero la sincronización no ha empezado.");
      expect(sync).not.toHaveBeenCalled();
      const button = screen.getByRole("button", {name: /Reintentar sincronización.*Prueba/});
      fireEvent.click(button);
      fireEvent.click(button);
      expect(screen.getByRole("region", {name: "Banca conectada"})).toHaveFocus();
      expect(sync).toHaveBeenCalledOnce();
      expect(sync).toHaveBeenCalledWith(connection.id);
      await act(async () => request.resolve());
      expect(props.refresh).toHaveBeenCalledOnce();
      expect(screen.getByRole("status")).toHaveTextContent("Sincronización solicitada.");
      expect(screen.queryByRole("alert")).toBeNull();
    });

  it("lets the owner pick the right bank when the queue failure is ambiguous", async () => {
    const sync = vi.spyOn(bankingApi, "syncBank").mockResolvedValue({});
    visit("bank_notice=error&bank_result=queue_failed");
    render(<AccountsView {...props} connections={[connection, {...connection, id: 17, bank_name: "Otra"}]} />);
    fireEvent.click(screen.getByRole("button", {name: "Revisar conexiones"}));
    const banks = screen.getByRole("region", {name: "Banca conectada"});
    expect(banks).toHaveFocus();
    expect(sync).not.toHaveBeenCalled();
    await act(async () => {fireEvent.click(within(banks).getByRole("button", {name: "Sincronizar Otra"}));});
    expect(sync).toHaveBeenCalledWith(17);
  });

  it("honours the server capability when the queue failed", () => {
    visit("bank_notice=error&bank_result=queue_failed");
    render(<AccountsView {...props} connections={[{...connection, can_sync: false}]} />);
    expect(screen.queryByRole("button", {name: /Reintentar sincronización|Sincronizar Prueba/})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Revisar conexiones"}));
    expect(screen.getByRole("region", {name: "Banca conectada"})).toHaveFocus();
  });

  it("offers a manual destination when no active account can receive a CSV", () => {
    visit("bank_notice=error&bank_result=empty");
    render(<AccountsView {...props} accounts={[]} connections={[]} />);
    expect(screen.getByRole("alert")).toHaveTextContent("No hay cuentas activas para importar movimientos.");
    const add = screen.getByRole("button", {name: /^(Añadir cuenta|Nueva cuenta manual)$/});
    expect(add).toHaveTextContent("Añadir cuenta");
    fireEvent.click(add);
    expect(screen.getByLabelText("Nombre")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de cuenta"}));
    expect(add).toHaveFocus();
    expect(screen.getByRole("button", {name: "Importar CSV en euros"})).toBeEnabled();
  });

  it("opens the actual CSV upload dialog with focus on the file, even if older rows are pending", async () => {
    vi.spyOn(reviewApi, "bankReview").mockResolvedValue({rows: [], unlinked_transfers: [], categories: [], refund_candidates: []});
    const profile = {id: 9, name: "Extracto", delimiter: ",", date_format: "%Y-%m-%d", date_column: "date",
      description_column: "description", amount_column: "amount", category_column: "", subcategory_column: ""};
    vi.spyOn(importsApi, "imports").mockResolvedValue({accounts: [account], profiles: [profile], batches: [], default_profile_id: 9});
    function Screens() {
      const routeKey = useRouteKey();
      return parseRoute().tab === "review" ? <ReviewView connections={[]} routeKey={routeKey} />
        : <AccountsView {...props} pendingCsvReviewCount={2} onOpenReview={search => navigateRoute({tab: "review", search})} />;
    }
    visit("bank_notice=error&bank_result=empty");
    render(<Screens />);
    const button = screen.getByRole("button", {name: "Importar CSV en euros"});
    button.focus();
    expect(button).toHaveFocus();
    fireEvent.click(button);
    const file = await screen.findByLabelText("Archivo CSV");
    expect(file).toHaveFocus();
    expect(file).toHaveAttribute("type", "file");
    expect(file).toHaveAttribute("accept", ".csv,text/csv");
    expect(parseRoute().search.get("focus")).toBe("csv-import");
    const statement = new File(["date,description,amount\n2026-07-01,Café,-1.50"], "extracto.csv", {type: "text/csv"});
    fireEvent.change(file, {target: {files: [statement]}});
    expect(screen.getByRole("button", {name: "Subir CSV"})).toBeEnabled();
  });
});

describe("A new bank consent with manual accounts", () => {
  const choice = {
    bank: "Banco Norte", token: "one-off", expires_in: 600, skipped_currency: 0, skipped_other: 0,
    local: [{id: 42, name: "Mi cuenta"}],
    remote: [{name: "Diaria", ending: "4820", can_link: true}, {name: "Ahorro", ending: "", can_link: true}],
  };

  it("uses only the selected account once, even with repeated submits", async () => {
    visit("bank_notice=choose&bank_result=choose");
    const result = deferred<{ok: true; linked: number}>();
    const confirm = vi.spyOn(accountsApi, "chooseBankAccounts").mockReturnValue(result.promise);
    render(<StrictMode><AccountsView {...props} bankChoice={choice} /></StrictMode>);
    expect(location.search).toBe("?tab=accounts");
    expect(screen.getByRole("heading", {name: /Banco Norte/})).toHaveFocus();
    const [first, second] = screen.getAllByRole("combobox");
    const submit = screen.getByRole("button", {name: "Vincular y sincronizar"});
    expect(first).toHaveAccessibleName(/4820/);
    expect(submit).toBeDisabled();
    fireEvent.change(first, {target: {value: "42"}});
    expect(within(second).getByRole("option", {name: "Mi cuenta"})).toBeDisabled();
    fireEvent.change(second, {target: {value: "new"}});
    fireEvent.click(submit);
    fireEvent.submit(first.closest("form")!);
    expect(confirm).toHaveBeenCalledExactlyOnceWith("one-off", {targets: [42, null]});
    await act(async () => result.resolve({ok: true, linked: 2}));
    expect(screen.getByRole("status")).toHaveTextContent("2 de 2");
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(props.refresh).toHaveBeenCalledOnce();
  });

  it("keeps the cancellation result after creating an account and refreshing the choice", async () => {
    vi.spyOn(accountsApi, "createAccount").mockResolvedValue({ok: true, account: {...account, id: 8}});
    vi.spyOn(accountsApi, "chooseBankAccounts").mockResolvedValue({ok: true, revoked: false});
    const view = render(<AccountsView {...props} bankChoice={choice} />);
    fireEvent.click(screen.getByRole("button", {name: "Añadir cuenta"}));
    const input = await screen.findByLabelText("Nombre");
    fireEvent.change(input, {target: {value: "Nueva"}});
    fireEvent.submit(input.closest("form")!);
    expect(await screen.findByText("Cuenta creada.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comprueba en tu banco");
    view.rerender(<AccountsView {...props} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Comprueba en tu banco");
    expect(screen.queryByText("Cuenta creada.")).toBeNull();
  });

  it("can cancel before selecting anything and reports an unconfirmed revocation", async () => {
    const confirm = vi.spyOn(accountsApi, "chooseBankAccounts").mockResolvedValue({ok: true, revoked: false});
    const refresh = vi.fn().mockRejectedValue(new Error("offline"));
    render(<AccountsView {...props} bankChoice={choice} refresh={refresh} />);
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Comprueba en tu banco");
    expect(confirm).toHaveBeenCalledExactlyOnceWith("one-off", {cancel: true});
    expect(refresh).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Comprueba en tu banco");
  });
});
