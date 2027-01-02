import {act, fireEvent, render, screen, within} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {MoneyAmountPrivacy} from "../ui/finance/MoneyAmount";
import {AccountsView} from "../features/accounts/AccountsView";
import {AccountDetailView} from "../features/accounts/AccountDetailView";
import type {Account, Connection} from "../shared/model/accounts";
import type {AccountDetail, ReconciliationSnapshot} from "../features/accounts/types";

const api = vi.hoisted(() => ({
  accountDetail: vi.fn(),
  bankConnectOptions: vi.fn(),
  startBankConnect: vi.fn(),
  createAccount: vi.fn(),
  deleteAccount: vi.fn(),
  reconciliations: vi.fn(),
  saveReconciliation: vi.fn(),
  updateAccount: vi.fn(),
  syncBank: vi.fn(),
}));
vi.mock("../features/accounts/api", () => ({accountsApi: api}));
vi.mock("../shared/api/banking", () => ({bankingApi: api}));

const account: Account = {
  id: 1, name: "Día a día", kind: "checking", kind_display: "Cuenta corriente",
  opening_balance: 42, balance: 53.8, color: "#123456", active: true, bank_link: null,
};
const connection: Connection = {
  id: 8, accounts: [account], bank_name: "Prueba", bank_country: "ES", authorized_until: "",
  status: "authorized", status_display: "", sync_status: "idle", sync_status_display: "",
  last_synced_at: "", last_synced_at_display: "", sync_started_at: "", sync_started_at_display: "", last_error: "",
};
const detail: AccountDetail = {
  account, connection: null, recent: [], latest_reconciliation: null,
  period: {start: "2026-07-01", end: "2026-07-31", income: 30, expense: 18.2},
};
const snapshot: ReconciliationSnapshot = {
  id: 3, date: "2026-07-16", statement_balance: 47.15, ledger_balance: 53.8, difference: -6.65,
  status: "difference", status_display: "Diferencia", created_at: "2026-07-16T10:00:00Z",
  current_ledger_balance: 53.8, ledger_change: 0, stale: false,
  diagnosis: {pending_bank: 0, pending_imports: 0, possible_duplicates: 0},
};
const props = {
  accounts: [account], connections: [], bankingConfigured: true, pendingBankReviewCount: 0,
  onOpenReview: vi.fn(), onNavigateAccount: vi.fn(), refresh: vi.fn<() => Promise<void>>(async () => undefined),
};

beforeEach(() => {
  vi.resetAllMocks();
  window.history.replaceState({}, "", "/?tab=accounts");
  api.accountDetail.mockImplementation(async (id: number) => ({
    ...detail, account: id === 1 ? account : {...account, id, name: "Reserva"},
  }));
});

describe("AccountsView", () => {
  it("returns from an unavailable account and focuses the requested bank section on same-tab navigation", async () => {
    api.accountDetail.mockRejectedValueOnce(new Error("Cuenta no disponible."));
    const view = render(<AccountsView {...props} routeKey="http://localhost/?tab=accounts&account=99" />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Cuenta no disponible.");
    fireEvent.click(screen.getByRole("button", {name: "Volver a cuentas"}));
    expect(props.onNavigateAccount).toHaveBeenCalledWith(null);
    view.rerender(<AccountsView {...props} routeKey="http://localhost/?tab=accounts" />);
    view.rerender(<AccountsView {...props} routeKey="http://localhost/?tab=accounts#bank-connections" />);
    expect(screen.getByRole("region", {name: "Banca conectada"})).toHaveFocus();
  });

  it("refreshes the open detail when its bank finishes synchronising without clearing the statement draft", async () => {
    const syncing = {...connection, sync_status: "syncing", sync_status_display: "Sincronizando"};
    const idle = {...connection, sync_status_display: "Sincronizada", last_synced_at_display: "Nunca"};
    const at = (item: Connection) => <AccountsView {...props} routeKey="http://localhost/?tab=accounts&account=1" connections={[item]} />;
    api.accountDetail.mockResolvedValueOnce({...detail, connection: syncing}).mockResolvedValueOnce({...detail, connection: idle});
    const view = render(at(syncing));
    const balance = await screen.findByLabelText("Saldo según el extracto");
    fireEvent.change(balance, {target: {value: "65.4"}});
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Día a día"}));
    expect(screen.getByRole("button", {name: "Sincronizando…"})).toBeDisabled();
    view.rerender(at(idle));
    expect(await screen.findByText("Sin sincronizaciones completadas")).toBeVisible();
    expect(screen.queryByText(/Sincronizada|Nunca/)).not.toBeInTheDocument();
    expect(api.accountDetail).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("65.4");
  });

  it("keeps the previous balance separate from a failed attempt and an older last booking", async () => {
    const linked = {...account, bank_link: {
      id: 21, connection_id: connection.id, display_name: account.name, remote_balance: 74.52,
      remote_balance_currency: "EUR", remote_balance_type: "CLBD", remote_balance_reference_date: "2026-07-14",
      balance_updated_at: "2026-07-15T20:00:00+02:00", last_transaction_date: "2026-07-16",
    }};
    const bank = {...connection, accounts: [linked], sync_status: "error", last_synced_at: "2026-07-15T20:05:00+02:00",
      last_attempt_at: "2026-07-16T00:01:00+02:00"};
    api.accountDetail.mockResolvedValueOnce({
      ...detail, account: linked, connection: bank,
      bank_daily_reconciliation: {last_booking_date: "2026-07-03", has_verified_closes: false, first_difference: null},
    });
    render(<AccountsView {...props} connections={[bank]} accounts={[linked]} routeKey="/?tab=accounts&account=1" />);
    const table = await screen.findByLabelText("Saldo informado por el banco");
    expect(table).toHaveTextContent("Saldo sin confirmar");
    expect(table).toHaveTextContent("Saldo anterior");
    expect(table).toHaveTextContent(/Último intento de sincronización.*0:01/);
    expect(table).toHaveTextContent(/Última descarga completa.*20:05/);
    expect(table).toHaveTextContent("Última consulta de movimientos16/07/2026");
    expect(table).toHaveTextContent("Último apunte recibido03/07/2026");
    expect(screen.getByText("Error de sincronización")).toBeVisible();
    expect(api.syncBank).not.toHaveBeenCalled();
  });

  it("presents the counts and available sync actions supplied by the server", () => {
    const current = {...account, transaction_count: 1};
    const other = {...account, id: 2, name: "Otra", transaction_count: 0};
    render(<AccountsView {...props} accounts={[current, other]} connections={[{...connection, can_sync: false}]} />);
    const first = screen.getByRole("button", {name: "Abrir detalle de Día a día"});
    const second = screen.getByRole("button", {name: "Abrir detalle de Otra"});
    expect(within(first).getByText("1 movimiento")).toBeVisible();
    expect(within(second).getByText("0 movimientos")).toBeVisible();
    expect(screen.getByText("Sin sincronizaciones completadas")).toBeVisible();
    expect(screen.queryByRole("button", {name: "Sincronizar Prueba"})).not.toBeInTheDocument();
  });

  it("switches the existing accounts in place and preserves their actions, order and privacy", () => {
    const accounts = [account, {...account, id: 2, name: "Otra", balance: -890.12, active: false}];
    render(<AccountsView {...props} accounts={accounts} totalBalance={53.8} privateAmounts />);
    const registry = screen.getByRole("region", {name: "Saldos por cuenta"});
    const entries = () => within(registry).getAllByRole("button", {name: /^Abrir detalle de/});
    const [first, other] = entries();
    expect(registry).not.toHaveAttribute("data-list");
    fireEvent.click(screen.getByRole("button", {name: "Ver lista"}));
    expect(entries()[0]).toBe(first);
    expect(entries()[1]).toBe(other);
    expect(within(registry).getAllByLabelText("Importe oculto")).toHaveLength(2);
    expect(registry).not.toHaveTextContent(/53,80|890,12/);
    fireEvent.click(other);
    expect(props.onNavigateAccount).toHaveBeenCalledWith(2);
    fireEvent.click(screen.getByRole("button", {name: "Ver tarjetas"}));
    expect(entries()[0]).toBe(first);
    expect(props.refresh).not.toHaveBeenCalled();
  });

  it("only treats unavailable banking as a note when there is no bank task or first account to handle", () => {
    const idle = {...props, bankingConfigured: false};
    const view = render(<AccountsView {...idle} />);
    const overview = view.container.querySelector(".accounts-overview");
    expect(overview).toHaveAttribute("data-bank-notice");
    expect(screen.getByText(/La banca conectada aún no/)).toBeVisible();
    for (const change of [{accounts: []}, {canSetupBank: true}, {bankingConfigured: true}, {connections: [connection]},
      {pendingBankReviewCount: 2}, {routeKey: "/?tab=accounts&bank_notice=error&bank_result=empty"}]) {
      view.rerender(<AccountsView {...idle} {...change} />);
      expect(overview).not.toHaveAttribute("data-bank-notice");
    }
  });

  it("uses the authoritative active balance and keeps bank and CSV queues separate", () => {
    const accounts = [account, {...account, id: 2, name: "Otra", balance: 980, active: false}];
    const view = render(<AccountsView {...props} accounts={accounts} connections={[connection]} totalBalance={870.23} pendingBankReviewCount={2} pendingCsvReviewCount={1} />);
    const summary = screen.getByRole("region", {name: "Resumen de cuentas"});
    expect(within(summary).getByLabelText("Saldo total: 870,23 €")).toBeVisible();
    expect(screen.getByRole("button", {name: "Abrir detalle de Día a día"})).toHaveTextContent("Cuenta corriente · Manual");
    expect(screen.getByText("Cuentas inactivas (1)")).toBeVisible();
    expect(screen.getByText("Prueba")).toBeVisible();
    expect(screen.getByRole("button", {name: "Sincronizar Prueba"})).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Revisar 2"}));
    fireEvent.click(screen.getByRole("button", {name: "Archivos CSV 1 fila pendiente"}));
    fireEvent.click(screen.getByRole("button", {name: "Importar CSV"}));
    view.rerender(<AccountsView {...props} totalBalance={0} pendingCsvReviewCount={0} />);
    expect(screen.queryByRole("button", {name: "Importar CSV"})).not.toBeInTheDocument();
    expect(within(summary).getByLabelText("Saldo total: 0,00 €")).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Archivos CSV Importar CSV"}));
    expect(props.onOpenReview.mock.calls.map(([search]) => search.get("focus"))).toEqual(["bank-review", "csv-review", "csv-import", "csv-import"]);
    view.rerender(<AccountsView {...props} />);
    expect(summary).toHaveTextContent("No disponible");
    expect(within(summary).queryByLabelText(/Saldo total:/)).not.toBeInTheDocument();
  });

  it("conceals the summary and each account, including archived balances, before opening a detail", () => {
    const accounts = [account, {...account, id: 2, name: "Otra", balance: 980.52, active: false}];
    const view = render(<AccountsView {...props} accounts={accounts} totalBalance={870.23} />);
    expect(screen.getByLabelText("Saldo de Día a día: 53,80 €")).toBeVisible();
    view.rerender(<AccountsView {...props} accounts={accounts} totalBalance={870.23} privateAmounts />);
    expect(screen.getByRole("heading", {name: "Cuentas inactivas (1)"})).toBeVisible();
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(3);
    expect(document.body).not.toHaveTextContent(/870,23|53,80|980,52/);
    expect(screen.queryByLabelText(/^Saldo (total|de)/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Abrir detalle de Otra"}));
    expect(props.onNavigateAccount).toHaveBeenCalledWith(2);
  });

  it("does not reveal a long balance through its layout in a private screen", () => {
    const view = (privateAmounts: boolean) => <MoneyAmountPrivacy.Provider value={privateAmounts}>
      <AccountsView {...props} totalBalance={-1234567.89} />
    </MoneyAmountPrivacy.Provider>;
    const {container, rerender} = render(view(false));
    expect(container.querySelector(".accounts-summary dd")).toHaveAttribute("data-long-amount");
    rerender(view(true));
    expect(container.querySelector(".accounts-summary dd")).not.toHaveAttribute("data-long-amount");
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(2);
  });

  it("labels the first manual account and distinguishes recovery from creating another account", () => {
    const view = render(<AccountsView {...props} accounts={[]} totalBalance={0} />);
    const add = screen.getByRole("button", {name: "Añadir cuenta"});
    expect(add).toHaveTextContent("Añadir cuenta");
    expect(screen.getByText(/Añade una cuenta manual/)).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: /Importar CSV requiere una cuenta activa/}));
    expect(props.onOpenReview.mock.calls[0][0].get("focus")).toBe("csv-import");
    fireEvent.click(add);
    expect(screen.getByLabelText("Nombre")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de cuenta"}));
    expect(add).toHaveFocus();
    expect(api.createAccount).not.toHaveBeenCalled();

    view.rerender(<AccountsView {...props} accounts={[{...account, active: false}]} totalBalance={0} />);
    expect(screen.queryByText(/Añade una cuenta manual/)).not.toBeInTheDocument();
    expect(screen.getByText(/«Editar».*«Cuenta activa»/)).toBeVisible();
    expect(screen.getByRole("button", {name: "Añadir cuenta"})).toHaveTextContent("Añadir cuenta");
    expect(screen.getByRole("button", {name: "Acciones de Día a día"})).toBeVisible();

    view.rerender(<AccountsView {...props} />);
    expect(screen.queryByText("Aún no hay cuentas activas.")).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Añadir cuenta"})).not.toHaveTextContent("Añadir cuenta");
  });

  it("keeps the full account name while validating the server's trimmed Unicode limit", async () => {
    api.createAccount.mockResolvedValueOnce({account});
    render(<AccountsView {...props} />);
    fireEvent.click(screen.getByRole("button", {name: "Añadir cuenta"}));
    const field = screen.getByRole("textbox", {name: "Nombre"});
    const save = screen.getByRole("button", {name: "Guardar cuenta"});
    const limit = "A".repeat(79) + "🏠";
    for (const invalid of ["   ", limit + "a"]) {
      fireEvent.change(field, {target: {value: invalid}});
      fireEvent.click(save);
      expect(field).toHaveFocus();
      expect(field).toHaveValue(invalid);
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(field).toHaveAccessibleDescription(screen.getByRole("alert").textContent!);
      expect(api.createAccount).not.toHaveBeenCalled();
    }
    fireEvent.change(field, {target: {value: `  ${limit}  `}});
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).not.toHaveAttribute("aria-describedby");
    fireEvent.click(save);
    expect(await screen.findByText("Cuenta creada.")).toBeVisible();
    expect(api.createAccount).toHaveBeenCalledOnce();
  });

  it("returns focus to the compact add button when the first active account replaces the empty state", async () => {
    api.createAccount.mockResolvedValueOnce({account});
    const view = render(<AccountsView {...props} accounts={[]} />);
    fireEvent.click(screen.getByRole("button", {name: "Añadir cuenta"}));
    fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: account.name}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar cuenta"}));
    expect(await screen.findByText("Cuenta creada.")).toBeVisible();
    view.rerender(<AccountsView {...props} />);
    expect(screen.getByRole("button", {name: "Añadir cuenta"})).toHaveFocus();
  });

  it("uses the same editor from detail and registry, keeping the new account draft separate", async () => {
    const view = render(<AccountsView {...props} />);
    const add = screen.getByRole("button", {name: "Añadir cuenta"});
    fireEvent.click(add);
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Borrador"}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de cuenta"}));
    expect(add).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Día a día"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue(account.name);
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de cuenta"}));
    fireEvent.click(add);
    expect(screen.getByLabelText("Nombre")).toHaveValue("Borrador");
    expect(screen.getByLabelText("Saldo inicial")).toHaveValue("0");
    fireEvent.click(screen.getByRole("button", {name: "Cerrar editor de cuenta"}));

    view.rerender(<AccountsView {...props} routeKey="http://localhost/?tab=accounts&account=1" />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones de Día a día"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar"}));
    expect(props.onNavigateAccount).toHaveBeenCalledWith(null, "replace");
    view.rerender(<AccountsView {...props} />);
    expect(screen.getByLabelText("Nombre")).toHaveValue(account.name);
    expect(screen.getByLabelText("Saldo inicial")).toHaveValue("42");
    api.updateAccount.mockResolvedValue({ok: true, account});
    fireEvent.click(screen.getByRole("button", {name: "Guardar cuenta"}));
    expect(await screen.findByText("Cuenta actualizada.")).toBeInTheDocument();
    expect(api.updateAccount).toHaveBeenCalledWith(1, {
      name: account.name, opening_balance: "42", kind: account.kind, active: true, color: account.color,
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Añadir cuenta"}));
    expect(screen.getByLabelText("Nombre")).toHaveValue("Borrador");
    expect(api.createAccount).not.toHaveBeenCalled();
  });

  it("does not offer to repeat a completed deletion when refreshing the registry fails", async () => {
    api.deleteAccount.mockResolvedValueOnce({ok: true});
    props.refresh.mockRejectedValueOnce(new Error("Sin conexión"));
    render(<AccountsView {...props} />);
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Día a día"}));
    fireEvent.click(screen.getByRole("button", {name: "Eliminar"}));
    fireEvent.click(screen.getByRole("button", {name: "Eliminar cuenta"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("La cuenta se eliminó, pero no se pudo actualizar la lista.");
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.deleteAccount).toHaveBeenCalledOnce();
  });

  it.each(["list", "detail"])("tracks an accepted sync after a failed first read in the %s without another POST", async (place) => {
    api.accountDetail.mockResolvedValue({...detail, connection});
    api.syncBank.mockResolvedValue({ok: true});
    props.refresh.mockRejectedValueOnce(new Error("Sin respuesta")).mockRejectedValueOnce(new Error("Sin respuesta"));
    const routeKey = place === "detail" ? "/?tab=accounts&account=1" : "/?tab=accounts";
    render(<AccountsView {...props} connections={[connection]} routeKey={routeKey} />);
    if (place === "detail") fireEvent.click(await screen.findByRole("button", {name: "Acciones de Día a día"}));
    const sync = screen.getByRole("button", {name: /^Sincronizar/});
    vi.useFakeTimers();
    try {
      await act(async () => {fireEvent.click(sync);});
      expect(screen.queryByText(/No se pudo iniciar la sincronización/)).toBeNull();
      expect(props.refresh).toHaveBeenCalledOnce();
      expect(screen.getByText(/Volveremos a consultar el estado/)).toBeVisible();
      if (place === "list") fireEvent.click(sync);
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(props.refresh).toHaveBeenCalledTimes(2);
      expect(screen.getByText(/Volveremos a consultar el estado/)).toBeVisible();
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(screen.queryByText(/Volveremos a consultar el estado/)).toBeNull();
      expect(api.syncBank).toHaveBeenCalledOnce();
      expect(api.syncBank).toHaveBeenCalledWith(connection.id);
      await act(async () => vi.advanceTimersByTimeAsync(20_000));
      expect(props.refresh).toHaveBeenCalledTimes(3);
      expect(screen.queryByText(/Sin respuesta/)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("polls a syncing bank once per interval, without overlapping reads or polling after completion", async () => {
    vi.useFakeTimers();
    try {
      let finish!: () => void;
      props.refresh.mockImplementationOnce(() => new Promise<void>((resolve) => {finish = resolve;}))
        .mockRejectedValueOnce(new Error("Sin respuesta"));
      const active = [{...connection, sync_status: "syncing"}];
      const view = render(<AccountsView {...props} connections={active} />);
      const later = (ms: number) => act(async () => {await vi.advanceTimersByTimeAsync(ms);});
      await later(30_000);
      expect(props.refresh).toHaveBeenCalledOnce();
      await act(async () => finish());
      await later(20_000);
      expect(props.refresh).toHaveBeenCalledTimes(3);
      view.rerender(<AccountsView {...props} connections={[connection]} />);
      await later(20_000);
      expect(props.refresh).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("disambiguates connections with the same bank name before disconnecting", () => {
    render(<AccountsView {...props} connections={[connection, {...connection, id: 9, bank_country: "FR"}]} />);
    expect(screen.getByRole("button", {name: "Desconectar Prueba (ES)"})).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: "Desconectar Prueba (FR)"}));
    expect(screen.getByRole("dialog")).toHaveTextContent("Prueba (FR)");
  });

  it("uses the device region, ignores stale countries and searches personal banks locally", async () => {
    const region = vi.spyOn(navigator, "language", "get").mockReturnValue("en-FR");
    const countries = ["ES", "FR", "DE"];
    const banks = Array.from({length: 14}, (_, i) => ({name: i === 12 ? "München" : `Bank ${i}`, country: "DE"}));
    let finish!: (value: unknown) => void;
    api.bankConnectOptions.mockResolvedValueOnce({countries, country: "FR", banks: [{name: "Bank 0", country: "FR"}]})
      .mockImplementationOnce(() => new Promise(resolve => {finish = resolve;}))
      .mockResolvedValueOnce({countries, country: "DE", banks});
    api.startBankConnect.mockRejectedValueOnce(new Error("Cancelled"));
    try {
      render(<AccountsView {...props} />);
      const panel = within(document.getElementById("bank-connections")!);
      fireEvent.click(panel.getByRole("button", {name: /Conectar (otro )?banco$/}));
      const country = await panel.findByLabelText("País del banco");
      expect(country).toHaveValue("FR");
      expect(api.bankConnectOptions).toHaveBeenCalledWith("FR", expect.anything());
      expect(within(country).getByRole("option", {name: "Alemania"})).toHaveValue("DE");
      fireEvent.change(country, {target: {value: "ES"}});
      expect(panel.queryByLabelText("Banco")).not.toBeInTheDocument();
      fireEvent.change(country, {target: {value: "DE"}});
      const search = await panel.findByLabelText("Buscar banco");
      await act(async () => finish({countries, country: "ES", banks: []}));
      expect(country).toHaveValue("DE");
      fireEvent.change(search, {target: {value: "xyz"}});
      expect(panel.getByRole("button", {name: "Autorizar con mi banco"})).toBeDisabled();
      fireEvent.change(search, {target: {value: "munchen"}});
      expect(panel.getByLabelText("Banco")).toHaveValue("München");
      fireEvent.click(panel.getByRole("button", {name: "Autorizar con mi banco"}));
      await panel.findByText("Cancelled");
      expect(api.startBankConnect).toHaveBeenCalledWith(expect.objectContaining({bank_country: "DE", bank_name: "München"}));
      expect(api.bankConnectOptions).toHaveBeenCalledTimes(3);
    } finally {
      region.mockRestore();
    }
  });

  it.each(["close", "detail"])("keeps the bank selection and ignores cancelled authorization on %s", async (leave) => {
    let finish!: (value: unknown) => void;
    let reject!: (reason: Error) => void;
    api.bankConnectOptions.mockResolvedValueOnce({country: "ES", countries: ["ES"], banks: []})
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    api.startBankConnect.mockImplementationOnce(() => new Promise((_, fail) => {reject = fail;}));
    const view = render(<AccountsView {...props} />);
    const panel = () => within(document.getElementById("bank-connections")!);
    fireEvent.click(panel().getByRole("button", {name: /Conectar (otro )?banco$/}));
    const retry = await panel().findByRole("button", {name: "Volver a consultar"});
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(retry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retry);
    expect(api.bankConnectOptions).toHaveBeenCalledTimes(2);
    await act(async () => finish({country: "ES", countries: ["ES"], banks: [{name: "Uno", country: "ES"}, {name: "Dos", country: "ES"}]}));
    const bank = await panel().findByLabelText("Banco");
    expect(bank).toHaveFocus();
    fireEvent.change(bank, {target: {value: "Dos"}});
    view.rerender(<AccountsView {...props} routeKey="http://localhost/?tab=accounts&account=1" />);
    await screen.findByRole("heading", {name: account.name});
    view.rerender(<AccountsView {...props} />);
    expect(panel().getByLabelText("Banco")).toHaveValue("Dos");
    fireEvent.click(panel().getByRole("button", {name: "Autorizar con mi banco"}));
    fireEvent.click(panel().getByRole("button", {name: "Redirigiendo…"}));
    expect(api.startBankConnect).toHaveBeenCalledOnce();
    expect(api.startBankConnect).toHaveBeenCalledWith(expect.objectContaining({bank_name: "Dos", bank_country: "ES"}));
    if (leave === "close") {
      fireEvent.click(panel().getByRole("button", {name: "Cerrar conexión bancaria"}));
      expect(panel().queryByRole("button", {name: "Redirigiendo…"})).not.toBeInTheDocument();
    } else {
      view.rerender(<AccountsView {...props} routeKey="http://localhost/?tab=accounts&account=1" />);
    }
    await act(async () => reject(new Error("Autorización antigua")));
    if (leave === "close") fireEvent.click(panel().getByRole("button", {name: /Conectar (otro )?banco$/}));
    else view.rerender(<AccountsView {...props} />);
    expect(await panel().findByLabelText("Banco")).toHaveValue("Dos");
    expect(screen.queryByText("Autorización antigua")).not.toBeInTheDocument();
  });

  it("keeps the directory retry focused until banks are ready and ignores an earlier opening", async () => {
    let finish!: (value: unknown) => void;
    api.bankConnectOptions.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}))
      .mockRejectedValueOnce(new Error("Directorio sin conexión"))
      .mockResolvedValueOnce({country: "ES", countries: ["ES"], banks: [{name: "Nuevo", country: "ES"}]});
    render(<AccountsView {...props} />);
    const panel = within(document.getElementById("bank-connections")!);
    fireEvent.click(panel.getByRole("button", {name: /Conectar (otro )?banco$/}));
    fireEvent.click(panel.getByRole("button", {name: "Cerrar conexión bancaria"}));
    fireEvent.click(panel.getByRole("button", {name: /Conectar (otro )?banco$/}));
    const retry = await panel.findByRole("button", {name: "Reintentar carga de bancos"});
    fireEvent.click(retry);
    expect(retry).toHaveFocus();
    expect(await panel.findByLabelText("Banco")).toHaveFocus();
    await act(async () => finish({country: "ES", countries: ["ES"], banks: [{name: "Anterior", country: "ES"}]}));
    expect(panel.getByLabelText("Banco")).toHaveValue("Nuevo");
    expect(api.bankConnectOptions).toHaveBeenCalledTimes(3);
  });
});

describe("AccountDetailView", () => {
  const at = (id: number) => <AccountDetailView accountId={id} onBack={vi.fn()} onEdit={vi.fn()} onOpenTransactions={vi.fn()} onSync={vi.fn()} />;

  it("uses the last day of the server statement for the initial date and upper limit", async () => {
    vi.setSystemTime(new Date("2026-08-01T12:30:00Z"));
    try {
      render(at(1));
      const date = await screen.findByLabelText("Fecha del extracto");
      expect(date).toHaveValue(detail.period.end);
      expect(date).toHaveAttribute("max", detail.period.end);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never applies a late reconciliation to another account, even after returning to the same id", async () => {
    let finish!: (value: unknown) => void;
    api.saveReconciliation.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}));
    const view = render(at(1));
    fireEvent.change(await screen.findByLabelText("Saldo según el extracto"), {target: {value: "47.15"}});
    fireEvent.click(screen.getByRole("button", {name: "Comprobar saldo"}));
    view.rerender(at(2));
    await screen.findByRole("heading", {name: "Reserva"});
    expect(screen.getByRole("button", {name: "Comprobar saldo"})).not.toHaveAttribute("aria-busy", "true");
    view.rerender(at(1));
    const next = await screen.findByLabelText("Saldo según el extracto");
    fireEvent.change(next, {target: {value: "25.03"}});
    await act(async () => finish({ok: true, snapshot}));
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("25.03");
    expect(screen.queryByText("Hay una diferencia pendiente de revisar.")).not.toBeInTheDocument();
  });

  it("keeps a check committed during a bank read and accepts later changes to that check", async () => {
    const linked: AccountDetail = {...detail, connection};
    let finish!: (value: AccountDetail) => void;
    api.accountDetail.mockResolvedValueOnce(linked)
      .mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce({...linked, latest_reconciliation: {...snapshot, stale: true, status: "stale", ledger_change: 2}});
    api.saveReconciliation.mockResolvedValueOnce({ok: true, snapshot});
    render(at(account.id));
    const sync = async () => {
      fireEvent.click(await screen.findByRole("button", {name: "Acciones de Día a día"}));
      await act(async () => {fireEvent.click(screen.getByRole("button", {name: "Sincronizar"}));});
    };
    await sync();
    expect(api.accountDetail).toHaveBeenCalledTimes(2);
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "47.15"}});
    fireEvent.click(screen.getByRole("button", {name: "Comprobar saldo"}));
    await screen.findByText("Hay una diferencia pendiente de revisar.");
    await act(async () => finish(linked));
    expect(screen.getByText("Hay una diferencia pendiente de revisar.")).toBeInTheDocument();
    await sync();
    expect(await screen.findByText("El saldo de ese día ha cambiado. Vuelve a conciliar.")).toBeInTheDocument();
    expect(screen.getByText("Cambio posterior")).toBeInTheDocument();
  });

  it("also masks a reconciliation received with the private account detail", async () => {
    api.accountDetail.mockResolvedValueOnce({...detail, latest_reconciliation: snapshot});
    render(<AccountDetailView accountId={1} privateAmounts onBack={vi.fn()} onEdit={vi.fn()} onOpenTransactions={vi.fn()} onSync={vi.fn()} />);
    await screen.findByText("Hay una diferencia pendiente de revisar.");
    const result = screen.getByText("Extracto").closest("dl")!;
    expect(result).not.toHaveTextContent(/47,15|53,80|6,65/);
    expect(within(result).getAllByText(/••••/)).toHaveLength(3);
  });

  it("loads other statements on demand, retries independently and masks both the result and the history", async () => {
    api.accountDetail.mockResolvedValueOnce({...detail, latest_reconciliation: snapshot});
    const previous = {...snapshot, id: 2, date: "2026-07-14", statement_balance: 86.38};
    api.reconciliations.mockRejectedValueOnce(new Error("Historial no disponible."))
      .mockResolvedValueOnce({snapshots: [snapshot, previous]});
    render(<MoneyAmountPrivacy.Provider value>{at(1)}</MoneyAmountPrivacy.Provider>);
    const opener = await screen.findByRole("button", {name: "Otras comprobaciones"});
    expect(api.reconciliations).not.toHaveBeenCalled();
    fireEvent.click(opener);
    const history = screen.getByRole("dialog", {name: "Otras comprobaciones"});
    expect(await within(history).findByRole("alert")).toHaveTextContent("Historial no disponible.");
    fireEvent.click(within(history).getByRole("button", {name: "Reintentar"}));
    expect(await within(history).findByText(/14\/07\/2026/)).toBeVisible();
    expect(api.reconciliations).toHaveBeenLastCalledWith(1);
    expect(history).not.toHaveTextContent("16/07/2026");
    expect(document.body).not.toHaveTextContent(/47,15|53,80|6,65|86,38/);
    expect(within(history).getAllByText(/••••/)).toHaveLength(3);
    fireEvent.click(screen.getByRole("button", {name: "Cerrar historial de comprobaciones"}));
    expect(opener).toHaveFocus();
    expect(api.accountDetail).toHaveBeenCalledTimes(1);
  });

  it("posts the submitted decimal string and keeps edits made while the check is pending", async () => {
    let finish!: (value: unknown) => void;
    api.saveReconciliation.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}));
    render(at(1));
    const balance = await screen.findByLabelText("Saldo según el extracto");
    fireEvent.change(screen.getByLabelText("Fecha del extracto"), {target: {value: snapshot.date}});
    fireEvent.change(balance, {target: {value: "47,150"}});
    fireEvent.click(screen.getByRole("button", {name: "Comprobar saldo"}));
    expect(api.saveReconciliation).toHaveBeenCalledWith(1, {date: snapshot.date, statement_balance: "47.150"});
    fireEvent.change(balance, {target: {value: "50"}});
    await act(async () => finish({ok: true, snapshot}));
    expect(await screen.findByText("Hay una diferencia pendiente de revisar.")).toBeInTheDocument();
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("50");
  });
});
