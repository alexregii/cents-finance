import {deferred} from "../test-fixtures/async";
import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {todayInputValue} from "../format";
import {ApiError} from "../shared/api/client";
import {consumeCategoryRuleDraftHandoff} from "../shared/lib/categoryRuleDraftHandoff";
import {TransactionsView} from "../features/transactions/TransactionsView";
import {toLedgerCapabilities} from "../features/transactions/ledgerAdapter";
import type {BootstrapPayload, OptionsPayload} from "../shared/model/bootstrap";
import type {Transaction} from "../shared/model/transactions";

const apiMock = vi.hoisted(() => ({
  archiveTransaction: vi.fn(),
  bulkCategory: vi.fn(),
  createTransfer: vi.fn(),
  createTransaction: vi.fn(),
  reopenTransaction: vi.fn(),
  transactions: vi.fn(),
  updateTransaction: vi.fn(),
}));

vi.mock("../features/transactions/api", () => ({transactionsApi: apiMock}));

const movement = {
  id: 41,
  kind: "income",
  kind_display: "Ingreso",
  amount: 120,
  signed_amount: 120,
  date: "2026-03-10",
  description: "Sobre-reembolso",
  notes: "",
  account: {id: 1, name: "Principal", active: true},
  category: null,
  source: "manual",
  source_display: "Manual",
  refund_for_id: 17,
  is_refund: true,
  is_transfer: false,
  tags: [],
  attachments: [],
  statistics_attribution: {applied_amount: 100, extra_income: 20},
} as unknown as Transaction;

const listPayload = {
  count: 1,
  page: 1,
  page_size: 50,
  num_pages: 1,
  has_next: false,
  has_previous: false,
  results: [movement],
  filters: {accounts: [], categories: [], kinds: [], sources: []},
  summary: {income: 120, expense: 40, net: 80, excluded: 12, count: 1},
  statistics_attribution: {gross_expense: 100, refunds_applied: 100, extra_income: 20, net_expense: 0},
};

const bootstrap = {accounts: [], categories: []} as unknown as BootstrapPayload;
const options = {
  accounts: [],
  categories: [],
  refund_candidates: [],
  account_kinds: [],
  category_kinds: [],
  transaction_kinds: [],
  transaction_sources: [],
  recurring_frequencies: [],
} as OptionsPayload;

const payloadWithDescription = (description: string) => ({...listPayload, results: [{...movement, description}]});
function resetScenario(url = "/?tab=transactions") {
  vi.useRealTimers();
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState({}, "", url);
  apiMock.transactions.mockReset().mockResolvedValue(listPayload);
  apiMock.createTransaction.mockReset();
  apiMock.updateTransaction.mockReset().mockResolvedValue({ok: true, transaction: movement});
  apiMock.archiveTransaction.mockReset();
  apiMock.bulkCategory.mockReset();
  apiMock.reopenTransaction.mockReset();
}

function moreAction(name: string) {
  fireEvent.click(screen.getByRole("button", {name: "Más opciones de movimientos"}));
  return within(screen.getByRole("dialog", {name: "Movimientos"})).getByRole("button", {name});
}

function applyFilters() {
  fireEvent.click(screen.getByRole("button", {name: "Aplicar filtros"}));
}

function expectTotalsClosed() {
  expect(screen.queryByRole("dialog", {name: "Totales de esta vista"})).toBeNull();
  expect(screen.queryByText("Neto operativo")).toBeNull();
  expect(document.body).not.toHaveTextContent(/(?:^|[^\d])0,00\s*€/);
}

function showTotals() {
  fireEvent.click(screen.getByRole("button", {name: "Totales de esta vista"}));
}

it("prepares a draft rule from a categorized movement without changing the ledger", async () => {
  resetScenario();
  const onNewRule = vi.fn();
  const category = {id: 4, name: "Ventas", display_name: "Ventas", kind: "income", active: true} as NonNullable<Transaction["category"]>;
  const purchase = {...movement, description: "Pago por trabajo", category, refund_for_id: null, is_refund: false};
  apiMock.transactions.mockResolvedValue({...listPayload, results: [purchase]});
  render(<TransactionsView bootstrap={{...bootstrap, categories: [category]}} options={options} onChanged={vi.fn()} onNewRule={onNewRule} />);
  const actions = await screen.findByRole("button", {name: "Acciones para Pago por trabajo", expanded: false});
  expect(screen.queryByText("Crear regla con este concepto")).toBeNull();
  expect(screen.queryByRole("button", {name: "Crear regla para Pago por trabajo"})).toBeNull();
  fireEvent.click(actions);
  fireEvent.click(screen.getByRole("button", {name: "Crear regla para Pago por trabajo"}));
  expect(onNewRule).toHaveBeenCalledOnce();
  expect(consumeCategoryRuleDraftHandoff()).toMatchObject({
    description: purchase.description, match_mode: "exact", kind: "income", account: 1, category: 4, amount_min: null, amount_max: null,
  });
  expect(consumeCategoryRuleDraftHandoff()).toBeNull();
  expect(apiMock.updateTransaction).not.toHaveBeenCalled();
});

describe("statistical transaction drill-down", () => {
  const januaryReport = "/?tab=transactions&date_from=2026-01-01&date_to=2026-01-31&statistics_attribution=report";
  const requested = () => Object.fromEntries(apiMock.transactions.mock.lastCall?.[0] as URLSearchParams);

  beforeEach(() => {
    resetScenario();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("explains the exact income contribution on expansion and masks both parts in private mode", async () => {
    resetScenario("/?tab=transactions&date_from=2026-03-01&date_to=2026-03-31&kind=income&category_family=uncategorized&statistics_attribution=income");
    apiMock.transactions.mockResolvedValue({
      ...listPayload, results: [{...movement, attributed_income: 17.50}],
      statistics_attribution: {income: 17.50, extra_income: 17.50},
      summary: {income: 17.50, expense: 0, net: 17.50, count: 1, excluded: 0},
    });
    const props = {options, bootstrap, onChanged: vi.fn()};
    const {rerender} = render(<TransactionsView {...props} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    expect(screen.getByText(/100,00.*aplicado al gasto original.*17,50.*en esta categoría/)).toBeVisible();
    expect(apiMock.transactions.mock.calls[0][0].get("statistics_attribution")).toBe("income");
    rerender(<TransactionsView {...props} privateAmounts />);
    showTotals();
    expect(screen.getByText("Ingresos atribuidos")).toBeVisible();
    expect(screen.queryByText("Gasto neto")).toBeNull();
    expect(document.body).not.toHaveTextContent(/100,00|17,50|120,00/);
    expect(screen.queryByLabelText(/100,00|17,50|120,00/)).toBeNull();
  });

  it("keeps the query and search focus while the keyboard is composing text", async () => {
    resetScenario(januaryReport);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn()} />);
    await screen.findByText("Sobre-reembolso");
    const search = screen.getByRole("searchbox");
    search.focus();
    fireEvent.change(search, {target: {value: "東京"}});
    fireEvent.keyDown(search, {key: "Enter", isComposing: true});
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, {key: "Escape", keyCode: 229});
    expect(search).toHaveValue("東京");
    fireEvent.keyDown(search, {key: "Escape"});
    expect(search).toHaveValue("");
  });

  it("drops report attribution when applying a staged amount before the search delay", async () => {
    resetScenario(januaryReport);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn()} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "12,34"}});
    fireEvent.click(screen.getByRole("button", {name: /^Filtros/}));
    applyFilters();
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    const query = apiMock.transactions.mock.calls[1][0] as URLSearchParams;
    expect(query.get("q")).toBe("12,34");
    expect(query.has("statistics_attribution")).toBe(false);
  });

  it("counts a period once, explains the refund requirements, and resets all other criteria with the search", async () => {
    resetScenario("/?tab=transactions&date_from=2025-01-01&date_to=2025-01-31&page=3");
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn()} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "Tienda"}});
    fireEvent.click(screen.getByRole("button", {name: "Filtros, 1 aplicado"}));
    const filters = within(screen.getByRole("dialog", {name: "Filtros"}));
    expect(filters.getByRole("button", {name: "Cerrar"})).toHaveFocus();
    expect(screen.getByRole("combobox", {name: "Origen"})).toBeVisible();
    expect(screen.getByRole("textbox", {name: "Concepto exacto"})).toBeVisible();
    expect(screen.getByRole("combobox", {name: "Reembolsos"})).toHaveAccessibleDescription(/fecha de compra/);
    fireEvent.click(screen.getByRole("checkbox", {name: "Solo con adjuntos"}));
    fireEvent.change(screen.getByRole("textbox", {name: "Concepto exacto"}), {target: {value: "Ropa"}});
    applyFilters();
    await waitFor(() => expect(requested()).toMatchObject({q: "Tienda", description: "Ropa", has_attachment: "1", page: "1"}));
    fireEvent.click(screen.getByRole("button", {name: "Limpiar búsqueda"}));
    await waitFor(() => expect(requested()).not.toHaveProperty("q"));
    expect(requested()).toMatchObject({description: "Ropa", has_attachment: "1", page: "1"});
    fireEvent.click(screen.getByRole("button", {name: "Filtros, 3 aplicados"}));
    fireEvent.click(screen.getByRole("button", {name: "Quitar filtros"}));
    await waitFor(() => expect(requested()).toEqual({analytics: "all", page: "1"}));
    fireEvent.click(screen.getByRole("button", {name: "Filtros"}));
    expect(screen.getByRole("combobox", {name: "Reembolsos"})).toHaveAccessibleDescription(/rango personalizado con inicio y fin/);
  });

  it("enforces control contracts for the ledger and transfers", async () => {
    const {container} = render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");

    expect(container.querySelectorAll(".button, .icon-button")).toHaveLength(0);
    expect(screen.getByRole("button", {name: "Vistas guardadas"})).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByRole("button", {name: "Añadir movimiento"})).not.toBeInTheDocument();
    const transferButton = moreAction("Registrar traspaso");
    expect(transferButton).toHaveClass("ui-button", "ui-button--secondary");

    fireEvent.click(transferButton);
    const transferForm = screen.getByRole("form", {name: "Traspaso entre cuentas"});
    expect(within(transferForm).getByRole("combobox", {name: "Origen"})).toHaveClass("ui-select");
    expect(within(transferForm).getByRole("textbox", {name: "Importe"})).toHaveClass("ui-input");
    expect(within(transferForm).getByRole("textbox", {name: "Notas"})).toHaveClass("ui-textarea");
    expect(within(transferForm).getByText(/Necesitas dos cuentas activas/)).toBeVisible();
    expect(within(transferForm).getByRole("button", {name: "Registrar traspaso"})).toBeDisabled();
    fireEvent.click(within(transferForm).getByRole("button", {name: "Cancelar"}));
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus();
  });

  it("prefetches the ledger but releases its keyboard handlers on exit", async () => {
    const props = {options, bootstrap, onChanged: vi.fn(async () => undefined)};
    const {rerender} = render(<TransactionsView {...props} isActive={false} />);
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledOnce());
    await act(async () => rerender(<TransactionsView {...props} />));
    const row = (await screen.findByText("Sobre-reembolso")).closest("li")!;
    const trigger = within(row).getByRole("button", {name: /^Acciones para/});
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    rerender(<TransactionsView {...props} isActive={false} />);
    expect(fireEvent.keyDown(document, {key: "Escape"})).toBe(true);
    expect(trigger).not.toHaveFocus();
    expect(row).toBeInTheDocument();
    await act(async () => rerender(<TransactionsView {...props} />));
    expect(screen.getByText("Sobre-reembolso").closest("li")).toBe(row);
    expect(fireEvent.keyDown(document, {key: "Escape"})).toBe(false);
    expect(trigger).toHaveFocus();
  });

  it("resumes a saved view draft without taking focus from the destination", async () => {
    const props = {options, bootstrap, onChanged: vi.fn(async () => undefined)};
    const page = (active: boolean) => <>
      <button>Destino</button>
      <TransactionsView {...props} isActive={active} />
    </>;
    const {rerender} = render(page(true));
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: "Vistas guardadas"}));
    fireEvent.click(screen.getByRole("button", {name: "Guardar filtros actuales"}));
    const name = screen.getByRole("textbox", {name: "Nombre de la vista"});
    expect(name).toHaveFocus();
    fireEvent.change(name, {target: {value: "Borrador"}});
    rerender(page(false));
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    await act(async () => rerender(page(true)));
    expect(screen.getByRole("textbox", {name: "Nombre de la vista"})).toBe(name);
    expect(name).toHaveValue("Borrador");
    expect(destination).toHaveFocus();
  });

  it("preserves the manual draft and scroll position when a cached tab becomes active", async () => {
    resetScenario(januaryReport);
    const view = (isActive: boolean) => <TransactionsView
      options={options} bootstrap={bootstrap} onChanged={vi.fn()} openComposerToken={1} isActive={isActive}
    />;
    const {rerender} = render(view(true));
    const input = await screen.findByLabelText("Concepto");
    fireEvent.change(input, {target: {value: "Borrador al volver"}});
    const editor = screen.getByRole("dialog", {name: "Movimiento manual"});
    rerender(view(false));
    editor.scrollIntoView = vi.fn();
    rerender(view(true));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(screen.getByRole("dialog", {name: "Movimiento manual"})).toBe(editor);
    expect(editor).toBeVisible();
    expect(within(editor).getByLabelText("Concepto")).toHaveValue("Borrador al volver");
    expect(editor.scrollIntoView).not.toHaveBeenCalled();
  });

  it("distinguishes a stored transfer from a subsequent bootstrap failure without inviting a second submit", async () => {
    const accounts = [movement.account, {...movement.account, id: 2, name: "Destino"}];
    const onChanged = vi.fn().mockRejectedValue(new Error("No se pudo actualizar el saldo."));
    apiMock.createTransfer.mockResolvedValue({ok: true});
    render(<TransactionsView options={options} bootstrap={{...bootstrap, accounts}} onChanged={onChanged} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(moreAction("Registrar traspaso"));
    fireEvent.change(screen.getByLabelText("Importe"), {target: {value: "42.35"}});
    fireEvent.change(screen.getByLabelText("Fecha"), {target: {value: "2026-03-10"}});
    fireEvent.click(screen.getByRole("button", {name: "Registrar traspaso"}));
    await waitFor(() => expect(onChanged).toHaveBeenCalledOnce());
    expect(screen.getByText("Traspaso registrado. No se pudieron actualizar todos los resultados.")).toBeVisible();
    expect(screen.queryByLabelText("Importe")).not.toBeInTheDocument();
    expect(apiMock.createTransfer).toHaveBeenCalledOnce();
  });

  it("submits native transfer values and keeps the draft and field errors available for retry", async () => {
    const accounts = [movement.account, {...movement.account, id: 2, name: "Destino"}];
    apiMock.createTransfer.mockRejectedValueOnce(new ApiError("Datos rechazados.", 400, {
      amount: ["Revisa el importe."], date: ["Revisa la fecha."], description: ["Revisa el concepto."], notes: ["Revisa las notas."],
    }))
      .mockResolvedValueOnce({ok: true});
    render(<TransactionsView options={options} bootstrap={{...bootstrap, accounts}} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(moreAction("Registrar traspaso"));
    const amount = screen.getByLabelText("Importe");
    const date = screen.getByLabelText("Fecha");
    const description = screen.getByLabelText("Concepto");
    const notes = screen.getByLabelText("Notas");
    fireEvent.change(amount, {target: {value: "42.35"}});
    fireEvent.change(date, {target: {value: "2026-03-10"}});
    fireEvent.change(notes, {target: {value: "Prueba"}});
    const submit = screen.getByRole("button", {name: "Registrar traspaso"});
    fireEvent.click(submit);
    for (const control of [amount, date, description, notes]) expect(control).toBeDisabled();
    await screen.findByText("Revisa el importe.");
    expect(amount).toBeEnabled();
    expect(amount).toHaveAttribute("aria-invalid", "true");
    expect(amount).toHaveAccessibleDescription("Revisa el importe.");
    expect(date).toHaveAccessibleDescription("Revisa la fecha.");
    expect(description).toHaveAccessibleDescription("Revisa el concepto.");
    expect(notes).toHaveAccessibleDescription("Revisa las notas.");
    expect(amount).toHaveValue("42.35");
    expect(submit).toHaveFocus();
    fireEvent.click(submit);
    await screen.findByText("Traspaso registrado.");
    expect(apiMock.createTransfer).toHaveBeenCalledTimes(2);
    expect(apiMock.createTransfer.mock.calls[0]).toStrictEqual(apiMock.createTransfer.mock.calls[1]);
    const key = apiMock.createTransfer.mock.calls[0][0].idempotency_key;
    expect(key).toMatch(/^[a-f0-9-]{36}$/);
    expect(apiMock.createTransfer).toHaveBeenLastCalledWith({
      idempotency_key: key,
      source_account: "1", target_account: "2", amount: "42.35", date: "2026-03-10", description: "Traspaso", notes: "Prueba",
    });
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus();
  });

  it("does not silently switch the source account when it disappears during a transfer", async () => {
    const accounts = [movement.account, {...movement.account, id: 2, name: "Destino"}, {...movement.account, id: 3, name: "Otra"}];
    const props = {options, bootstrap: {...bootstrap, accounts}, onChanged: vi.fn(async () => undefined)};
    const {rerender} = render(<TransactionsView {...props} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(moreAction("Registrar traspaso"));
    fireEvent.change(screen.getByLabelText("Importe"), {target: {value: "10"}});
    rerender(<TransactionsView {...props} bootstrap={{...bootstrap, accounts: accounts.slice(1)}} />);
    fireEvent.click(screen.getByRole("button", {name: "Registrar traspaso"}));
    expect(apiMock.createTransfer).not.toHaveBeenCalled();
    const form = screen.getByRole("form", {name: "Traspaso entre cuentas"});
    expect(within(form).getByLabelText("Origen")).toBeInvalid();

    rerender(<TransactionsView {...props} bootstrap={{...bootstrap, accounts: []}} />);
    rerender(<TransactionsView {...props} bootstrap={{...bootstrap, accounts: accounts.slice(1)}} />);
    expect(within(form).getByLabelText("Importe")).toHaveValue("10");
    expect(within(form).getByLabelText("Origen")).toBeInvalid();
    expect(within(form).getByLabelText("Destino")).toBeInvalid();
    fireEvent.click(screen.getByRole("button", {name: "Registrar traspaso"}));
    expect(apiMock.createTransfer).not.toHaveBeenCalled();
  });

  it("replaces a pending search and the old selection when opening an explicit empty route", async () => {
    resetScenario("/?tab=transactions&q=inicial&page=3");
    const props = {options, bootstrap, onChanged: vi.fn(async () => undefined)};
    const {rerender} = render(<TransactionsView {...props} routeKey={window.location.href} />);
    await screen.findByText("Sobre-reembolso");
    vi.useFakeTimers();
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "pendiente"}});
    fireEvent.click(moreAction("Seleccionar"));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Sobre-reembolso"}));
    window.history.pushState({}, "", "/?tab=transactions&page=1");
    rerender(<TransactionsView {...props} routeKey={window.location.href} />);
    await act(async () => vi.advanceTimersByTimeAsync(300));
    expect(screen.queryByRole("checkbox", {name: "Seleccionar Sobre-reembolso"})).toBeNull();
    expect(screen.getByRole("searchbox")).toHaveValue("");
    expect(apiMock.transactions).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0])).toEqual({analytics: "all", page: "1"});
    expect(new URLSearchParams(location.search).get("page")).toBe("1");
  });

  it("aborts both superseded reads and only publishes the last A in A → B → A", async () => {
    resetScenario("/?tab=transactions&q=uno");
    const first = deferred<typeof listPayload>();
    const second = deferred<typeof listPayload>();
    const third = deferred<typeof listPayload>();
    apiMock.transactions.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise);
    const props = {options, bootstrap, onChanged: vi.fn(async () => undefined)};
    const {rerender, unmount} = render(<TransactionsView {...props} routeKey={window.location.href} />);
    for (const q of ["dos", "uno"]) {
      window.history.pushState({}, "", `/?tab=transactions&q=${q}`);
      rerender(<TransactionsView {...props} routeKey={window.location.href} />);
    }
    expect(apiMock.transactions.mock.calls.map(([params]) => params.get("q"))).toEqual(["uno", "dos", "uno"]);
    expect(apiMock.transactions.mock.calls.map(([, options]) => options?.signal.aborted)).toEqual([true, true, false]);
    await act(async () => third.resolve(payloadWithDescription("Resultado vigente")));
    await act(async () => {
      first.resolve(payloadWithDescription("Resultado obsoleto"));
      second.reject(new Error("Fallo obsoleto"));
    });
    expect(screen.getByText("Resultado vigente")).toBeInTheDocument();
    expect(screen.queryByText(/obsoleto/)).toBeNull();
    unmount();
    expect(apiMock.transactions.mock.calls[2][1].signal.aborted).toBe(true);
  });

  it("keeps the loading state until the first response", async () => {
    const request = deferred<typeof listPayload>();
    apiMock.transactions.mockReturnValue(request.promise);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(screen.getByText("Cargando movimientos…")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Totales de esta vista"})).toBeDisabled();
    expectTotalsClosed();
    await act(async () => { request.resolve(listPayload); await Promise.resolve(); });
    expect(await screen.findByText("Sobre-reembolso")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Totales de esta vista"})).toBeEnabled();
    showTotals();
    const totals = screen.getByRole("dialog", {name: "Totales de esta vista"});
    expect(within(totals).getByLabelText(/Neto operativo: 80,00\s*€/)).toBeVisible();
    expect(within(totals).getByText("Excluido")).toBeVisible();
  });

  it("reports the initial ledger request failure", async () => {
    apiMock.transactions.mockRejectedValueOnce(new Error("Servicio no disponible"));
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Servicio no disponible");
    expect(screen.getByRole("button", {name: "Totales de esta vista"})).toBeDisabled();
    expectTotalsClosed();
    expect(screen.queryByText("Excluido")).not.toBeInTheDocument();
  });

  it("keeps a failed read actionable through an incomplete retry, then focuses the recovered results", async () => {
    apiMock.transactions.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(null);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveAccessibleName("No se pudieron cargar los movimientos");
    expect(alert).toHaveAccessibleDescription("Puedes reintentar sin perder los filtros.");
    const retry = within(alert).getByRole("button", {name: "Reintentar"});
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", {name: "Reintentar"})).toHaveFocus());
    expect(screen.getByRole("alert")).toHaveAccessibleDescription("Puedes reintentar sin perder los filtros.");
    expect(screen.queryByText("No hay movimientos para mostrar.")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await screen.findByText("Sobre-reembolso");
    expect(screen.getByRole("region", {name: "Resultados del ledger"})).toHaveFocus();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(apiMock.transactions).toHaveBeenCalledTimes(3);
    expect(apiMock.transactions.mock.calls.slice(1).map(([, options]) => options.cache)).toEqual(["reload", "reload"]);
  });

  it("leaves the search field focused when a user moves on during a retry", async () => {
    const request = deferred<typeof listPayload>();
    apiMock.transactions.mockResolvedValueOnce({count: 0}).mockReturnValueOnce(request.promise);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    const retry = await screen.findByRole("button", {name: "Reintentar"});
    retry.focus();
    fireEvent.click(retry);
    expect(screen.getByRole("region", {name: "Resultados del ledger"})).toHaveFocus();
    const field = screen.getByRole("searchbox", {name: "Búsqueda"});
    field.focus();
    await act(async () => request.resolve(listPayload));
    await screen.findByText("Sobre-reembolso");
    expect(field).toHaveFocus();
  });

  it("offers a reset only for a filtered empty ledger", async () => {
    apiMock.transactions.mockResolvedValueOnce({...listPayload, count: 0, results: [], summary: {income: 0, expense: 0, net: 0, excluded: 0, count: 0}});
    const firstEmpty = render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(await screen.findByText("No hay movimientos para mostrar.")).toBeInTheDocument();
    expect(screen.queryByRole("button", {name: "Limpiar filtros"})).not.toBeInTheDocument();
    firstEmpty.unmount();

    window.history.replaceState({}, "", "/?tab=transactions&q=ausente");
    apiMock.transactions.mockResolvedValueOnce({...listPayload, count: 0, results: [], summary: {income: 0, expense: 0, net: 0, excluded: 0, count: 0}});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(await screen.findByRole("button", {name: "Limpiar filtros"})).toBeInTheDocument();
  });

  it("serializes category filters and restores them on remount", async () => {
    const parentCategory: BootstrapPayload["categories"][number] = {
      id: 3, name: "Ocio E2E", display_name: "Ocio E2E", kind: "expense", color: "#2563a8", icon: "tag",
      active: true, parent_id: null, exclude_from_analytics: false, sort_order: 0, is_favorite: false,
    };
    const childCategory: BootstrapPayload["categories"][number] = {
      ...parentCategory, id: 4, name: "Salidas E2E", display_name: "Ocio E2E · Salidas E2E", parent_id: 3,
    };
    const direct = {...movement, id: 51, kind: "expense", kind_display: "Gasto", description: "Ocio directo E2E", category: parentCategory} as Transaction;
    const child = {...movement, id: 52, kind: "expense", kind_display: "Gasto", description: "Salida hija E2E", category: childCategory} as Transaction;
    const unrelated = {...movement, id: 53, kind: "expense", kind_display: "Gasto", description: "Compra supermercado E2E", category: {...parentCategory, id: 9, name: "Comida E2E", display_name: "Comida E2E"}} as Transaction;
    const filtered = {...listPayload, count: 2, results: [direct, child]};
    const unfiltered = {...listPayload, count: 3, results: [direct, child, unrelated]};
    const bootstrapWithCategories = {...bootstrap, categories: [parentCategory, childCategory, unrelated.category as NonNullable<Transaction["category"]>]} as BootstrapPayload;
    const viewProps = {options, bootstrap: bootstrapWithCategories, onChanged: vi.fn(async () => undefined)};
    apiMock.transactions.mockImplementation(async (params: URLSearchParams) => params.get("category") === "3" ? filtered : unfiltered);
    const firstMount = render(<TransactionsView {...viewProps} />);
    await screen.findByText("Ocio directo E2E");
    fireEvent.click(screen.getByRole("button", {name: "Filtros"}));
    const category = screen.getByRole("combobox", {name: "Categoría"});
    expect(category.querySelector('option[value="3"]')).toHaveTextContent("Ocio E2E");
    expect(category.querySelector('option[value="4"]')).toHaveTextContent("Ocio E2E · Salidas E2E");

    fireEvent.change(category, {target: {value: "3"}});
    expect(apiMock.transactions).toHaveBeenCalledOnce();
    applyFilters();
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    const request = apiMock.transactions.mock.calls[1][0] as URLSearchParams;
    expect(Object.fromEntries(request)).toMatchObject({category: "3"});
    expect(request.has("category_family")).toBe(false);
    expect(request.has("statistics_attribution")).toBe(false);
    expect(window.location.search).toContain("category=3");
    expect(window.location.search).not.toContain("category_family");
    expect(window.location.search).not.toContain("statistics_attribution");
    expect(screen.getByText("Ocio directo E2E")).toBeInTheDocument();
    expect(screen.getByText("Salida hija E2E")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByText("Compra supermercado E2E")).not.toBeInTheDocument());

    firstMount.unmount();
    apiMock.transactions.mockClear();
    render(<TransactionsView {...viewProps} />);
    await screen.findByText("Ocio directo E2E");
    await waitFor(() => {
      const calls = apiMock.transactions.mock.calls;
      expect((calls[calls.length - 1]?.[0] as URLSearchParams).get("category")).toBe("3");
    });
    fireEvent.click(screen.getByRole("button", {name: /^Filtros/}));
    expect(screen.getByRole("combobox", {name: "Categoría"})).toHaveValue("3");
  });

  it("clears both date boundaries in one request", async () => {
    resetScenario("/?tab=transactions&date_from=2026-01-01&date_to=2026-01-31");
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: /Quitar filtro de periodo/}));
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    expect(apiMock.transactions).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).not.toHaveProperty("date_from");
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).not.toHaveProperty("date_to");
    expect(window.location.search).not.toContain("date_from");
    expect(window.location.search).not.toContain("date_to");
  });

  it("requests the selected page", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, count: 200, num_pages: 4, has_next: true});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    expect(screen.getByRole("navigation", {name: "Páginas de movimientos"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Ir a página 3"}));
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).toMatchObject({page: "3"});
  });

  it("shows the range covered by the current page", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, count: 73, page: 2, page_size: 25, num_pages: 3, has_previous: true, has_next: true});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    expect(screen.getByText("26–50 de 73 movimientos")).toHaveAttribute("aria-live", "polite");
    expect(screen.getByText("73 resultados en el registro")).toHaveAttribute("aria-live", "off");
  });

  it("debounces search queries by 250ms, resets pagination, resolves races, and preserves focus on search failure", async () => {
    vi.useFakeTimers();
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await act(async () => { await Promise.resolve(); });

    const search = screen.getByRole("searchbox");
    fireEvent.change(search, {target: {value: "supermercado"}});
    expect(search).toHaveValue("supermercado");
    expect(apiMock.transactions).toHaveBeenCalledOnce();

    await act(async () => { vi.advanceTimersByTime(249); });
    expect(apiMock.transactions).toHaveBeenCalledOnce();
    await act(async () => { vi.advanceTimersByTime(1); await Promise.resolve(); });
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).toMatchObject({q: "supermercado"});

    fireEvent.click(screen.getByRole("button", {name: "Limpiar búsqueda"}));
    await act(async () => { vi.advanceTimersByTime(250); await Promise.resolve(); });
    expect(Object.fromEntries(apiMock.transactions.mock.calls[2][0] as URLSearchParams)).not.toHaveProperty("q");

    resetScenario("/?tab=transactions&page=2&q=anterior");
    vi.useFakeTimers();
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "actual"}});
    expect(apiMock.transactions).toHaveBeenCalledOnce();
    await act(async () => { vi.advanceTimersByTime(250); await Promise.resolve(); });
    expect(apiMock.transactions).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).toMatchObject({q: "actual", page: "1"});

    resetScenario("/?tab=transactions");
    vi.useFakeTimers();
    const requests = [deferred<typeof listPayload>(), deferred<typeof listPayload>(), deferred<typeof listPayload>()];
    let nextRequest = 0;
    apiMock.transactions.mockImplementation(() => requests[nextRequest++].promise);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);

    const raceSearch = screen.getByRole("searchbox");
    fireEvent.change(raceSearch, {target: {value: "anterior"}});
    act(() => vi.advanceTimersByTime(250));
    fireEvent.change(raceSearch, {target: {value: "actual"}});
    act(() => vi.advanceTimersByTime(250));

    await act(async () => {
      requests[2].resolve(payloadWithDescription("Resultado actual"));
      await Promise.resolve();
    });
    expect(screen.getByText("Resultado actual")).toBeInTheDocument();

    await act(async () => {
      requests[1].resolve({...payloadWithDescription("Resultado anterior"), count: 8});
      await Promise.resolve();
    });
    expect(screen.getByText("Resultado actual")).toBeInTheDocument();
    expect(screen.queryByText("Resultado anterior")).not.toBeInTheDocument();
    expect(screen.getByText("1 resultado en el registro")).toHaveAttribute("aria-live", "polite");
    expect(screen.queryByText("8 resultados en el registro")).not.toBeInTheDocument();

    resetScenario("/?tab=transactions");
    vi.useFakeTimers();
    const failingSearch = deferred<typeof listPayload>();
    apiMock.transactions.mockResolvedValueOnce(listPayload).mockReturnValueOnce(failingSearch.promise);
    const {container} = render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText("Sobre-reembolso")).toBeInTheDocument();
    const resultCount = screen.getByText("1 resultado en el registro");
    const focusedSearch = screen.getByRole("searchbox");
    focusedSearch.focus();
    fireEvent.change(focusedSearch, {target: {value: "nuevo"}});
    expect(resultCount).toHaveTextContent("Actualizando resultados…");
    expect(resultCount).not.toHaveTextContent("1 resultado");
    await act(async () => { vi.advanceTimersByTime(250); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByText("Sobre-reembolso")).toBeInTheDocument();
    expect(screen.getByText("Actualizando resultados…")).toBe(resultCount);
    expect(container.querySelector(".view-stack > .sr-status")).toBeEmptyDOMElement();
    expect(container.querySelector(".view-stack")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByRole("button", {name: "Totales de esta vista"})).toBeEnabled();
    expectTotalsClosed();
    expect(focusedSearch).toHaveFocus();

    await act(async () => { failingSearch.reject(new Error("Fallo de la nueva consulta")); await Promise.resolve(); await Promise.resolve(); });
    expect(screen.getByRole("alert")).toHaveTextContent("Fallo de la nueva consulta");
    expect(resultCount).toHaveTextContent("Resultados anteriores");
    expect(resultCount).toHaveAttribute("aria-hidden", "true");
    expect(screen.getByText("Sobre-reembolso")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Totales de esta vista"})).toBeEnabled();
    expectTotalsClosed();
    expect(container.querySelector(".view-stack")).toHaveAttribute("aria-busy", "false");
    expect(focusedSearch).toHaveFocus();
    showTotals();
    const totals = screen.getByRole("dialog", {name: "Totales de esta vista"});
    expect(within(totals).getByLabelText(/Neto operativo: 80,00\s*€/)).toBeVisible();
  });

  it("does not attribute an empty response to a pending or failed search", async () => {
    resetScenario("/?tab=transactions&q=ninguno");
    const next = deferred<typeof listPayload>();
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [], count: 0}).mockReturnValueOnce(next.promise);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    const count = await screen.findByText("0 resultados en el registro");
    expect(count).toHaveAttribute("aria-live", "polite");
    expect(count).not.toHaveClass("sr-only");
    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "otro"}});
    expect(count).toHaveTextContent("Actualizando resultados…");
    expect(screen.queryByText("No hay movimientos para mostrar.")).not.toBeInTheDocument();
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    await act(async () => next.reject(new Error("Consulta no disponible")));
    expect(screen.getByRole("alert")).toHaveTextContent("Consulta no disponible");
    expect(screen.getByRole("alert")).not.toHaveTextContent("resultados anteriores");
    expect(count).toBeEmptyDOMElement();
  });

  it("preserves statistical drill-down attribution, pagination/retry context, and privacy redaction", async () => {
    resetScenario(januaryReport);
    const attributed = {...movement, id: 41, description: "Reembolso atribuido"};
    const normal = {...movement, id: 42, description: "Movimiento normal", is_refund: false, refund_for_id: null, statistics_attribution: undefined};
    apiMock.transactions.mockResolvedValue({...listPayload, count: 2, results: [attributed, normal]});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Reembolso atribuido");
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Reembolso atribuido"}));
    expect(screen.getByText(/100,00.*aplicado al gasto original.*20,00.*tratado como ingreso/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Movimiento normal", expanded: false}));
    const normalRow = screen.getByRole("button", {name: "Acciones para Movimiento normal", expanded: true}).closest("li");
    expect(normalRow).toBeVisible();
    expect(normalRow).not.toHaveTextContent(/aplicado al gasto original|tratado como ingreso/);
    showTotals();
    expect(screen.getByText("Gasto bruto")).toBeInTheDocument();

    resetScenario("/?tab=transactions");
    apiMock.transactions.mockResolvedValue({...listPayload, statistics_attribution: undefined});
    const {rerender} = render(<TransactionsView privateAmounts options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    const row = screen.getByText("Sobre-reembolso").closest("li");
    expect(row).not.toBeNull();
    expect(within(row!).getByLabelText("Importe oculto")).toBeInTheDocument();
    expect(within(row!).queryByLabelText(/Importe: \+120,00/)).not.toBeInTheDocument();
    rerender(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(within(screen.getByText("Sobre-reembolso").closest("li")!).getByLabelText(/Importe: \+120,00/)).toBeInTheDocument();

    resetScenario(januaryReport);
    apiMock.transactions.mockResolvedValueOnce({...listPayload, statistics_attribution: {...listPayload.statistics_attribution, savings_rate: 45.6}});
    render(<TransactionsView privateAmounts options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Sobre-reembolso"}));
    showTotals();
    expect(screen.queryByText(/100,00/)).not.toBeInTheDocument();
    expect(screen.queryByText(/20,00/)).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/100,00|20,00/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Tasa de ahorro/)).not.toBeInTheDocument();

    resetScenario("/?tab=transactions&date_from=2026-01-01&date_to=2026-01-31&analytics=included&category_family=4&statistics_attribution=purchase");
    apiMock.transactions.mockResolvedValue({...listPayload, count: 100, num_pages: 2, has_next: true});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    expect(screen.getByRole("button", {name: /Quitar filtro Reembolsos: Por fecha de compra/})).toBeEnabled();
    expect(screen.getByRole("button", {name: /Quitar filtro de periodo/})).toBeEnabled();
    expect(screen.getByRole("searchbox")).toBeEnabled();
    fireEvent.click(screen.getByRole("button", {name: "Página siguiente"}));
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).toMatchObject({
      date_from: "2026-01-01",
      date_to: "2026-01-31",
      analytics: "included",
      category_family: "4",
      statistics_attribution: "purchase",
      page: "2",
    });

    resetScenario(januaryReport);
    apiMock.transactions
      .mockRejectedValueOnce(new Error("Detalle no disponible"))
      .mockResolvedValueOnce(listPayload);
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Detalle no disponible");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await screen.findByText("Sobre-reembolso");
    expect(Object.fromEntries(apiMock.transactions.mock.calls[1][0] as URLSearchParams)).toMatchObject({
      date_from: "2026-01-01",
      date_to: "2026-01-31",
      statistics_attribution: "report",
      page: "1",
    });
  });

  it("edits a linked exact concept and falls back to movement dates when adding an account", async () => {
    resetScenario("/?tab=transactions&date_from=2025-01-01&date_to=2025-01-31&analytics=included&description=Tienda&statistics_attribution=purchase&page=2");
    const withAccount = {...bootstrap, accounts: [movement.account]};
    render(<TransactionsView options={options} bootstrap={withAccount} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    expect(requested()).toMatchObject({description: "Tienda", statistics_attribution: "purchase", page: "2"});
    expect(requested()).not.toHaveProperty("q");

    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    fireEvent.change(screen.getByRole("textbox", {name: "Concepto exacto"}), {target: {value: "Mercado"}});
    expect(requested().description).toBe("Tienda");
    applyFilters();
    await waitFor(() => expect(requested()).toMatchObject({description: "Mercado", statistics_attribution: "purchase", page: "1"}));
    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    fireEvent.change(screen.getByRole("combobox", {name: "Cuenta"}), {target: {value: "1"}});
    expect(screen.getByRole("combobox", {name: "Reembolsos"})).toHaveValue("");
    expect(screen.getByText(/se contarán por fecha del movimiento/)).toBeInTheDocument();
    applyFilters();
    await waitFor(() => expect(requested()).toMatchObject({
      description: "Mercado", account: "1", date_from: "2025-01-01", date_to: "2025-01-31", analytics: "included", page: "1",
    }));
    expect(requested()).not.toHaveProperty("statistics_attribution");
    showTotals();
    expect(screen.queryByRole("group", {name: "Desglose del cálculo"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));

    fireEvent.click(screen.getByRole("button", {name: "Quitar filtro Cuenta: Principal"}));
    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    fireEvent.change(screen.getByRole("combobox", {name: "Reembolsos"}), {target: {value: "purchase"}});
    applyFilters();
    await waitFor(() => expect(requested()).toMatchObject({description: "Mercado", statistics_attribution: "purchase"}));
    expect(requested()).not.toHaveProperty("account");
  });

  it("shows grouped families in the category control and removes them without clearing other filters", async () => {
    resetScenario("/?tab=transactions&category_family=4,uncategorized,7&kind=expense");
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    expect(requested()).toMatchObject({category_family: "4,uncategorized,7", kind: "expense"});
    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    expect(screen.getByRole("combobox", {name: "Categoría"})).toHaveValue("family:4,uncategorized,7");
    fireEvent.click(screen.getByRole("button", {name: /^Quitar filtro Categoría: .*Sin categoría/}));
    await waitFor(() => expect(requested()).not.toHaveProperty("category_family"));
    expect(requested()).toHaveProperty("kind", "expense");
  });

  const food = {id: 1, name: "Comida", display_name: "Comida", kind: "expense", color: "#267", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 0, is_favorite: false};
  const transport = {id: 2, name: "Transporte", display_name: "Transporte", kind: "expense", color: "#278", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false};
  const splitMovement = {
    ...movement,
    id: 77,
    kind: "expense",
    kind_display: "Gasto",
    amount: 100,
    signed_amount: -100,
    description: "Compra repartida importada",
    category: null,
    source: "csv",
    source_display: "Importación CSV",
    refund_for_id: null,
    is_refund: false,
    allocations: [
      {category: food, amount: 60, position: 0},
      {category: transport, amount: 40, position: 1},
    ],
    allocation_revision: 2,
  } as unknown as Transaction;
  const splitBootstrap = {...bootstrap, categories: [food, transport]} as unknown as BootstrapPayload;

  const purchase = {...splitMovement, source: "manual", description: "Mercado", amount: 12, signed_amount: -12,
    edit_revision: "source-only", notes: "private", attachments: [{id: 1, name: "original.pdf", url: "/original"}],
    tags: ["fruta, verdura", "casa"], allocations: splitMovement.allocations!.map((part, i) => ({...part, amount: i ? 8 : 4}))};

  async function repeatPurchase() {
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Mercado"}));
    fireEvent.click(screen.getByRole("button", {name: "Repetir Mercado"}));
    return within(await screen.findByRole("dialog", {name: "Repetir gasto"}));
  }

  it("repeats a manual purchase with a fresh draft and retries the same create after a lost response", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, results: [purchase]});
    apiMock.createTransaction.mockRejectedValueOnce(new TypeError("lost")).mockResolvedValueOnce({ok: true});
    render(<TransactionsView options={options} bootstrap={{...splitBootstrap, accounts: [purchase.account]}} onChanged={vi.fn()} />);
    const form = await repeatPurchase();
    expect(form.getByLabelText("Fecha")).toHaveValue(todayInputValue());
    expect(form.getByLabelText("Notas")).toHaveValue("");
    expect(form.getByLabelText("Etiquetas")).toHaveValue("fruta, verdura, casa");
    expect(form.queryByText("original.pdf")).toBeNull();
    fireEvent.change(form.getByRole("textbox", {name: "Importe"}), {target: {value: "14.00"}});
    expect(form.getByRole("status")).toHaveTextContent(/Falta por repartir.*2,00/);
    fireEvent.click(form.getByRole("button", {name: "Asignar resto a la partida 2"}));
    expect(form.getByLabelText("Importe de la partida 1")).toHaveValue("4.00");
    expect(form.getByLabelText("Importe de la partida 2")).toHaveValue("10.00");
    const save = form.getByRole("button", {name: "Guardar movimiento"});
    fireEvent.click(save);
    await form.findByRole("alert");
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.createTransaction).toHaveBeenCalledTimes(2));
    const [first, retry] = apiMock.createTransaction.mock.calls.map(([input]) => input);
    expect(retry).toEqual(first);
    expect(first).toMatchObject({kind: "expense", description: "Mercado", account: "1", amount: "14.00",
      idempotency_key: expect.stringMatching(/^[a-f0-9-]{36}$/), refund_for: "", notes: "", attachment: null,
      allocations: [{category_id: 1, amount: "4.00"}, {category_id: 2, amount: "10.00"}], tag_list: purchase.tags});
    expect(first.expected_revision).toBeUndefined();
    expect(first.expected_allocation_revision).toBeUndefined();
    expect(apiMock.updateTransaction).not.toHaveBeenCalled();
    expect(purchase.allocations[1].amount).toBe(8);
  });

  it("protects the repeated amounts and requires replacements for inactive destinations", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, results: [purchase]});
    const current = {...splitBootstrap, accounts: [{...purchase.account, id: 2}], categories: splitBootstrap.categories.slice(1)};
    render(<TransactionsView privateAmounts options={options} bootstrap={current} onChanged={vi.fn()} />);
    const form = await repeatPurchase();
    expect(form.queryByDisplayValue("12.00")).toBeNull();
    fireEvent.click(form.getByRole("button", {name: "Mostrar los importes de este borrador"}));
    expect(form.getByRole("textbox", {name: "Importe"})).toHaveFocus();
    expect(form.getByLabelText("Cuenta")).toHaveValue("");
    fireEvent.change(form.getByLabelText("Cuenta"), {target: {value: "2"}});
    fireEvent.change(form.getByRole("textbox", {name: "Importe"}), {target: {value: "11.99"}});
    expect(form.getByRole("status")).not.toHaveTextContent("0,01");
    fireEvent.click(form.getByRole("button", {name: "Asignar resto a la partida 1"}));
    expect(form.getByLabelText("Importe de la partida 1")).toHaveValue("3.99");
    fireEvent.click(form.getByRole("button", {name: "Guardar movimiento"}));
    expect(form.getByRole("alert")).toHaveTextContent("Elige otra categoría activa");
    fireEvent.click(form.getByRole("button", {name: "Cancelar"}));
    expect(apiMock.createTransaction).not.toHaveBeenCalled();
    expect(apiMock.updateTransaction).not.toHaveBeenCalled();
  });

  it("keeps subcategories when filtering the family by purchase date", async () => {
    resetScenario("/?tab=transactions&date_from=2026-03-01&date_to=2026-03-31");
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn()} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    const category = screen.getByRole("combobox", {name: "Categoría"});
    const option = within(category).getByRole<HTMLOptionElement>("option", {name: "Comida y subcategorías"});
    fireEvent.change(category, {target: {value: option.value}});
    fireEvent.change(screen.getByRole("combobox", {name: "Reembolsos"}), {target: {value: "purchase"}});
    applyFilters();
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    const params = apiMock.transactions.mock.lastCall?.[0] as URLSearchParams;
    expect(Object.fromEntries(params)).toMatchObject({category_family: "1", statistics_attribution: "purchase"});
    expect(params.has("category")).toBe(false);
  });

  it("distinguishes a direct category link from the whole family in purchase details", async () => {
    resetScenario("/?tab=transactions&date_from=2026-03-01&date_to=2026-03-31&category=1&statistics_attribution=purchase");
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn()} />);
    await screen.findByText("Sobre-reembolso");
    expect(screen.getByRole("button", {name: /Quitar filtro Categoría: Comida .+sin subcategoría/i})).toBeVisible();
    fireEvent.click(screen.getByRole("button", {name: /^Filtros,/}));
    const category = screen.getByRole("combobox", {name: "Categoría"});
    expect(category).toHaveValue("1");
    fireEvent.change(category, {target: {value: "family:1"}});
    applyFilters();
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(apiMock.transactions.mock.lastCall?.[0] as URLSearchParams))
      .toMatchObject({category_family: "1", statistics_attribution: "purchase"});
  });

  it.each([null, food])("guards quick corrections and can restore %s when a row leaves the filter", async (category) => {
    resetScenario("/?tab=transactions&kind=expense");
    const initial = {...splitMovement, allocations: [], description: "Mercado", category};
    const original = {...listPayload, results: [initial]};
    apiMock.transactions.mockResolvedValueOnce(original).mockResolvedValueOnce({...listPayload, results: [], count: 0})
      .mockResolvedValueOnce(original);
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [initial.id]});
    const changed = vi.fn(async () => undefined);
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={changed} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Mercado"}));
    fireEvent.change(screen.getByRole("combobox", {name: "Categoría de Mercado"}), {target: {value: "2"}});
    expect(await screen.findByRole("heading", {name: "No hay movimientos para mostrar."})).toBeVisible();
    expect(apiMock.bulkCategory).toHaveBeenLastCalledWith([initial.id], 2, category?.id ?? null);
    fireEvent.click(screen.getByRole("button", {name: "Deshacer"}));
    expect(await screen.findByRole("button", {name: "Acciones para Mercado"})).toBeVisible();
    expect(apiMock.bulkCategory).toHaveBeenLastCalledWith([initial.id], category?.id ?? null, 2);
    expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
    expect(changed).toHaveBeenCalledTimes(2);
  });

  it("makes the full Undo window available after a slow summary refresh releases the edited row", async () => {
    const row = {...splitMovement, allocations: [], description: "Mercado", category: food};
    const updated = {...row, category: transport};
    const change = deferred<void>();
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [row]})
      .mockResolvedValueOnce({...listPayload, results: [updated]})
      .mockResolvedValue({...listPayload, results: [row]});
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [row.id]});
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={() => change.promise} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Mercado"}));
    const category = screen.getByRole("combobox", {name: "Categoría de Mercado"});
    vi.useFakeTimers();
    await act(async () => { fireEvent.change(category, {target: {value: "2"}}); });
    expect(category).toHaveValue("2");
    expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
    act(() => vi.advanceTimersByTime(10_001));
    expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
    await act(async () => change.resolve());
    expect(screen.getByRole("button", {name: "Deshacer"})).toBeVisible();
    act(() => vi.advanceTimersByTime(9_999));
    fireEvent.click(screen.getByRole("button", {name: "Deshacer"}));
    vi.useRealTimers();
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenLastCalledWith([row.id], 1, 2));
  });

  it("keeps a failed Undo visible when the corrected row has already been closed", async () => {
    const row = {...splitMovement, allocations: [], description: "Mercado", category: food};
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [row]})
      .mockResolvedValue({...listPayload, results: [{...row, category: transport}]});
    apiMock.bulkCategory.mockResolvedValueOnce({ok: true}).mockRejectedValueOnce(new Error("La categoría ya cambió en otra ventana."));
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn(async () => undefined)} />);
    const trigger = await screen.findByRole("button", {name: "Acciones para Mercado"});
    fireEvent.click(trigger);
    fireEvent.change(screen.getByRole("combobox", {name: "Categoría de Mercado"}), {target: {value: "2"}});
    const undo = await screen.findByRole("button", {name: "Deshacer"});
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(undo);
    expect(await screen.findByRole("alert")).toHaveTextContent("La categoría ya cambió en otra ventana.");
    expect(apiMock.bulkCategory).toHaveBeenLastCalledWith([row.id], 1, 2);
    expect(screen.queryByRole("button", {name: "Deshacer"})).toBeNull();
    fireEvent.click(trigger);
    expect(screen.getAllByRole("alert")).toHaveLength(1);
    expect(screen.getByRole("combobox", {name: "Categoría de Mercado"})).toHaveValue("2");
  });

  it("keeps Undo on the last correction when a previous response arrives later", async () => {
    const rows = [11, 12].map((id) => ({...splitMovement, id, allocations: [], description: "Mercado", category: food}));
    const first = deferred<{ok: true; updated: number[]}>();
    const changed = vi.fn(async () => undefined);
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: rows})
      .mockResolvedValue({...listPayload, results: rows.map((row) => ({...row, category: transport}))});
    apiMock.bulkCategory.mockReturnValueOnce(first.promise).mockResolvedValue({ok: true, updated: [12]});
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={changed} />);
    const controls = await screen.findAllByRole("button", {name: "Acciones para Mercado"});
    for (const control of controls) {
      fireEvent.click(control);
      fireEvent.change(screen.getByRole("combobox", {name: "Categoría de Mercado"}), {target: {value: "2"}});
    }
    await screen.findByRole("button", {name: "Deshacer"});
    await act(async () => first.resolve({ok: true, updated: [11]}));
    await waitFor(() => expect(changed).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", {name: "Deshacer"}));
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenLastCalledWith([12], 1, 2));
  });

  it("honors the server's restrictions on a manual row", async () => {
    const actions = {edit: false, archive: false, reopen: false, allocate: false, categorize: false};
    apiMock.transactions.mockResolvedValue({...listPayload, results: [{...movement, actions}]});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    expect(screen.queryByRole("button", {name: /^(Editar|Archivar|Reabrir|Distribuir categorías) /})).toBeNull();
    expect(screen.queryByRole("combobox", {name: "Categoría de Sobre-reembolso"})).toBeNull();
  });

  it.each([true, false])("preserves the original revision, local draft and privacy on stale saves (%s)", async (privateAmounts) => {
    const row = {...movement, amount: 12, edit_revision: "opened"};
    const current = {...row, amount: 15, edit_revision: "latest"};
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [row]})
      .mockResolvedValue({...listPayload, results: [current]});
    apiMock.updateTransaction.mockRejectedValue(new ApiError("Modificado.", 409, undefined, "write_stale", {current}));
    render(<TransactionsView options={options} bootstrap={{...bootstrap, accounts: [row.account]}}
      onChanged={vi.fn()} privateAmounts={privateAmounts} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar Sobre-reembolso"}));
    const form = within(await screen.findByRole("dialog", {name: "Editar movimiento"}));
    const notes = form.getByLabelText("Notas");
    fireEvent.change(notes, {target: {value: "Local note"}});
    const save = form.getByRole("button", {name: "Guardar cambios"});
    fireEvent.click(save);
    const alert = await form.findByRole("alert");
    expect(alert).toHaveTextContent("Versión guardada");
    expect(alert).toHaveTextContent("Importe");
    if (privateAmounts) expect(alert).not.toHaveTextContent("15,00");
    else expect(alert).toHaveTextContent("15,00");
    expect(notes).toHaveValue("Local note");
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledTimes(2));
    const [first, second] = apiMock.updateTransaction.mock.calls;
    expect(first[1]).toMatchObject({expected_revision: "opened", notes: "Local note"});
    expect(second[1]).toEqual(first[1]);
  });

  it.each(["json", "ticket", "clear"])("only replaces legacy comma-containing tags when edited (%s)", async (mode) => {
    const row = {...movement, edit_revision: "original", tags: ["Casa, campo"]};
    apiMock.transactions.mockResolvedValue({...listPayload, results: [row]});
    render(<TransactionsView options={options} bootstrap={{...bootstrap, accounts: [row.account]}} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Editar Sobre-reembolso"}));
    const form = await screen.findByRole("dialog", {name: "Editar movimiento"});
    fireEvent.change(within(form).getByLabelText("Concepto"), {target: {value: "Rural"}});
    if (mode === "clear") fireEvent.change(within(form).getByLabelText("Etiquetas"), {target: {value: ""}});
    if (mode === "ticket") fireEvent.change(form.querySelector('input[type="file"]')!, {
      target: {files: [new File(["comprobante"], "ticket.pdf", {type: "application/pdf"})]},
    });
    fireEvent.click(within(form).getByRole("button", {name: "Guardar cambios"}));
    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledOnce());
    const patch = apiMock.updateTransaction.mock.calls[0][1];
    const field = (name: string) => mode === "ticket" ? patch.get(name) : patch[name];
    expect(field("idempotency_key")).toMatch(/^[a-f0-9-]{36}$/);
    expect(field("expected_revision")).toBe("original");
    if (mode === "ticket") expect(patch.has("tag_names")).toBe(false);
    else expect(patch.tag_names).toBe(mode === "clear" ? "" : undefined);
  });

  it.each(["manual", "split"])("shows the inactive category still assigned to a %s movement", async (mode) => {
    const category = {...splitBootstrap.categories[0], active: false};
    const row = mode === "manual"
      ? {...splitMovement, category, source: "manual", allocations: undefined}
      : {...splitMovement, allocations: [{category, amount: 60, position: 0}, splitMovement.allocations![1]]};
    apiMock.transactions.mockResolvedValue({...listPayload, results: [row]});
    const current = {...splitBootstrap, accounts: [row.account], categories: splitBootstrap.categories.slice(1)};
    render(<TransactionsView options={options} bootstrap={current} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", {name: `Acciones para ${row.description}`}));
    const action = mode === "manual" ? "Editar" : "Distribuir categorías";
    fireEvent.click(screen.getByRole("button", {name: `${action} ${row.description}`}));
    const form = within(await screen.findByRole("dialog"));
    const select = form.getByRole("combobox", {name: mode === "manual" ? "Categoría" : "Categoría de la partida 1"});
    expect(select).toHaveValue("1");
    expect(within(select).getByRole("option", {name: /Comida.*inactiva/})).toBeDisabled();
    fireEvent.change(select, {target: {value: ""}});
    expect(select).toHaveValue("");
  });

  it.each([["50.00", "50.00"], [".50", "99.50"]])("edits imported split purchases with %s and %s", async (first, second) => {
    expect(toLedgerCapabilities(splitMovement).allocate).toBe(true);
    const splitPayload = {...listPayload, results: [splitMovement]};
    apiMock.transactions.mockResolvedValue(splitPayload);
    apiMock.updateTransaction.mockResolvedValue({ok: true, transaction: splitMovement});
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn(async () => undefined)} />);

    const row = await screen.findByText("Compra repartida importada").then((element) => element.closest("li"));
    expect(row).not.toBeNull();
    fireEvent.click(within(row!).getByRole("button", {name: "Acciones para Compra repartida importada"}));
    fireEvent.click(within(row!).getByRole("button", {name: "Distribuir categorías Compra repartida importada"}));
    expect(await screen.findByRole("heading", {name: "Distribuir categorías"})).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Importe de la partida 1"), {target: {value: first}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 2"), {target: {value: second}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar partidas"}));

    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledWith(77, expect.objectContaining({
      expected_allocation_revision: 2,
      allocations: [
        {category_id: 1, amount: first},
        {category_id: 2, amount: second},
      ],
    })));
    await waitFor(() => expect(screen.getByRole("button", {name: "Acciones para Compra repartida importada"})).toHaveFocus());
  });

  it("edits a linked refund with two income categories", async () => {
    const refundIncome = {id: 1, name: "Reembolso", display_name: "Reembolso", kind: "income", color: "#267", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 0, is_favorite: false};
    const refundBonus = {id: 2, name: "Compensación", display_name: "Compensación", kind: "income", color: "#278", icon: "", active: true, parent_id: null, exclude_from_analytics: false, sort_order: 1, is_favorite: false};
    const linkedRefund = {
      ...movement,
      id: 79,
      kind: "income",
      kind_display: "Ingreso",
      amount: 130,
      signed_amount: 130,
      description: "Reembolso repartido importado",
      category: null,
      source: "csv",
      source_display: "Importación CSV",
      refund_for_id: 56,
      is_refund: true,
      allocations: [{category: refundIncome, amount: 65, position: 0}, {category: refundBonus, amount: 65, position: 1}],
      allocation_revision: 3,
    } as unknown as Transaction;
    apiMock.transactions.mockResolvedValue({...listPayload, results: [linkedRefund]});
    apiMock.updateTransaction.mockResolvedValue({ok: true, transaction: linkedRefund});
    render(<TransactionsView options={options} bootstrap={{...bootstrap, categories: [refundIncome, refundBonus]} as unknown as BootstrapPayload} onChanged={vi.fn(async () => undefined)} />);

    const refundRow = await screen.findByText(linkedRefund.description).then((element) => element.closest("li"));
    fireEvent.click(within(refundRow!).getByRole("button", {name: `Acciones para ${linkedRefund.description}`}));
    fireEvent.click(within(refundRow!).getByRole("button", {name: `Distribuir categorías ${linkedRefund.description}`}));
    expect(await screen.findByText("Lo aplicado reduce primero el gasto original. El exceso sigue esta distribución.")).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Importe de la partida 1"), {target: {value: "60.00"}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 2"), {target: {value: "70.00"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar partidas"}));

    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledWith(79, expect.objectContaining({
      expected_allocation_revision: 3,
      allocations: [
        {category_id: 1, amount: "60.00"},
        {category_id: 2, amount: "70.00"},
      ],
    })));
  });

  it("does not redirect a later focus change when opening an allocation", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, results: [splitMovement]});
    const page = (active: boolean) => <>
      <button>Destino</button>
      <div inert={!active}><TransactionsView options={options} bootstrap={splitBootstrap} isActive={active} onChanged={vi.fn()} /></div>
    </>;
    const {rerender} = render(page(true));
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para " + splitMovement.description}));
    fireEvent.click(screen.getByRole("button", {name: "Distribuir categorías " + splitMovement.description}));
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    rerender(page(false));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(destination).toHaveFocus();
    await act(async () => rerender(page(true)));
    expect(screen.getByLabelText("Categoría de la partida 1")).toBeVisible();
    expect(destination).toHaveFocus();
  });

  it("isolates late saves and resets drafts across rows", async () => {
    const split = (id: number, description: string) => ({
      ...splitMovement, id, description, source: "manual", source_display: "Manual",
    } as Transaction);
    const first = split(77, "Compra repartida A");
    const second = split(78, "Compra repartida B");
    const save = deferred<{ok: true; transaction: Transaction}>();
    apiMock.transactions.mockResolvedValue({...listPayload, results: [first, second]});
    apiMock.updateTransaction.mockReturnValueOnce(save.promise);
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn(async () => undefined)} />);

    const firstRow = await screen.findByText(first.description).then((element) => element.closest("li"));
    fireEvent.click(within(firstRow!).getByRole("button", {name: `Acciones para ${first.description}`}));
    fireEvent.click(within(firstRow!).getByRole("button", {name: `Distribuir categorías ${first.description}`}));
    fireEvent.click(screen.getByRole("button", {name: "Guardar partidas"}));
    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledWith(first.id, expect.any(Object)));

    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    const secondRow = screen.getByText(second.description).closest("li");
    fireEvent.click(within(secondRow!).getByRole("button", {name: `Acciones para ${second.description}`}));
    fireEvent.click(within(secondRow!).getByRole("button", {name: `Distribuir categorías ${second.description}`}));
    await waitFor(() => expect(screen.getByLabelText("Categoría de la partida 1")).toHaveFocus());

    await act(async () => save.resolve({ok: true, transaction: first}));
    await waitFor(() => expect(document.querySelector(".transaction-allocation-form__movement")).toHaveTextContent(second.description));
    expect(screen.queryByText("Distribución actualizada.")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Categoría de la partida 1")).toHaveFocus();

    resetScenario("/?tab=transactions");
    apiMock.transactions.mockResolvedValue({...listPayload, results: [first, second]});
    apiMock.updateTransaction.mockResolvedValue({ok: true, transaction: second});
    render(<TransactionsView options={options} bootstrap={splitBootstrap} onChanged={vi.fn(async () => undefined)} />);

    const switchFirst = await screen.findByText(first.description).then((element) => element.closest("li"));
    fireEvent.click(within(switchFirst!).getByRole("button", {name: `Acciones para ${first.description}`}));
    fireEvent.click(within(switchFirst!).getByRole("button", {name: `Distribuir categorías ${first.description}`}));
    fireEvent.change(screen.getByLabelText("Importe de la partida 1"), {target: {value: "50.00"}});
    fireEvent.change(screen.getByLabelText("Importe de la partida 2"), {target: {value: "50.00"}});

    const switchSecond = screen.getByText(second.description).closest("li");
    fireEvent.click(within(switchSecond!).getByRole("button", {name: `Acciones para ${second.description}`}));
    fireEvent.click(within(switchSecond!).getByRole("button", {name: `Distribuir categorías ${second.description}`}));
    await waitFor(() => expect(screen.getByLabelText("Importe de la partida 1")).toHaveValue("60.00"));
    expect(screen.getByLabelText("Importe de la partida 2")).toHaveValue("40.00");
    fireEvent.click(screen.getByRole("button", {name: "Guardar partidas"}));

    await waitFor(() => expect(apiMock.updateTransaction).toHaveBeenCalledWith(second.id, expect.objectContaining({
      expected_allocation_revision: 2,
      allocations: [
        {category_id: 1, amount: "60.00"},
        {category_id: 2, amount: "40.00"},
      ],
    })));
  });

  it("enforces ledger row capabilities, bank-origin reopen, fail-closed actions, and attachment disclosure", async () => {
    const csvMovement = {
      ...movement,
      id: 44,
      description: "Importado desde CSV",
      notes: "No debe aparecer en la fila",
      source: "csv",
      source_display: "CSV",
      tags: ["privado"],
      attachments: [{id: 1}, {id: 2}],
      category: {id: 7, display_name: "Hogar", color: "#2563eb"},
      is_refund: false,
      refund_for_id: null,
      statistics_attribution: {applied_amount: 90},
    } as unknown as Transaction;
    apiMock.transactions.mockResolvedValue({...listPayload, results: [csvMovement]});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Importado desde CSV");
    expect(screen.queryByText("2 adjuntos")).not.toBeInTheDocument();
    expect(screen.queryByText("No debe aparecer en la fila")).not.toBeInTheDocument();
    const csvRow = screen.getByText("Importado desde CSV").closest("li");
    expect(csvRow).not.toBeNull();
    fireEvent.click(within(csvRow!).getByRole("button", {name: /^Acciones para/}));
    expect(within(csvRow!).getByText("2 adjuntos")).toBeInTheDocument();
    expect(within(csvRow!).getByText(/^Importación CSV · /)).toBeInTheDocument();
    expect(within(csvRow!).getByText("No debe aparecer en la fila")).toBeInTheDocument();
    expect(within(csvRow!).getByText("#privado")).toBeInTheDocument();
    expect(within(csvRow!).getByRole("button", {name: "Reabrir Importado desde CSV"})).toBeInTheDocument();
    expect(within(csvRow!).queryByRole("button", {name: "Editar Importado desde CSV"})).not.toBeInTheDocument();

    resetScenario("/?tab=transactions");
    const linkedTransfer = {
      ...movement,
      id: 46,
      description: "Traspaso manual enlazado",
      kind: "transfer_out",
      signed_amount: -120,
      is_transfer: true,
      can_reopen: true,
      category: null,
    } as unknown as Transaction;
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [linkedTransfer]})
      .mockResolvedValueOnce({...listPayload, results: [{...linkedTransfer, description: "Traspaso reabierto"}]});
    apiMock.reopenTransaction.mockResolvedValue({ok: true, message: "Movimiento reabierto para revisión.", source: "bank", target: 5, removed: []});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Traspaso manual enlazado");
    const transferRow = screen.getByText("Traspaso manual enlazado").closest("li");
    expect(transferRow).not.toBeNull();
    fireEvent.click(within(transferRow!).getByRole("button", {name: /^Acciones para/}));
    fireEvent.click(within(transferRow!).getByRole("button", {name: "Reabrir Traspaso manual enlazado"}));
    await waitFor(() => expect(apiMock.reopenTransaction).toHaveBeenCalledWith(46));
    await waitFor(() => expect(apiMock.transactions).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("Traspaso reabierto")).toBeVisible();
    expect(screen.queryByText("Traspaso manual enlazado")).toBeNull();

    resetScenario("/?tab=transactions");
    const unknown = {...movement, id: 45, description: "Origen futuro", source: "future_source", source_display: "Futuro"};
    const transfer = {...movement, id: 46, description: "Traspaso interno", kind: "transfer_in", is_transfer: true, source: "csv"};
    apiMock.transactions.mockResolvedValue({...listPayload, count: 2, results: [unknown, transfer]});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Origen futuro");
    for (const description of ["Origen futuro", "Traspaso interno"]) {
      const row = screen.getByText(description).closest("li");
      expect(row).not.toBeNull();
      fireEvent.click(within(row!).getByRole("button", {name: /^Acciones para/}));
      expect(within(row!).getByRole("button", {name: `Archivar ${description}`})).toBeInTheDocument();
      expect(within(row!).queryByRole("button", {name: `Reabrir ${description}`})).not.toBeInTheDocument();
      expect(within(row!).queryByRole("button", {name: `Editar ${description}`})).not.toBeInTheDocument();
    }

    resetScenario("/?tab=transactions");
    const attachments = [
      {id: 1, name: "ticket.pdf", url: "/adjuntos/1/"},
      {id: 2, name: "factura.png", url: "/adjuntos/2/"},
    ];
    const attached = {...movement, description: "Compra con documentos", attachments};
    apiMock.transactions.mockResolvedValueOnce({...listPayload, results: [attached]});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    const attachedRow = (await screen.findByText("Compra con documentos")).closest("li");
    expect(attachedRow).not.toBeNull();
    fireEvent.click(within(attachedRow!).getByRole("button", {name: /^Acciones para/}));
    fireEvent.click(within(attachedRow!).getByRole("button", {name: "Ver adjuntos de Compra con documentos"}));
    const dialog = await screen.findByRole("dialog", {name: "Adjuntos de Compra con documentos"});
    expect(within(dialog).getByRole("link", {name: "ticket.pdf"})).toHaveAttribute("href", "/adjuntos/1/");
    expect(within(dialog).getByRole("link", {name: "factura.png"})).toHaveAttribute("href", "/adjuntos/2/");
    expect(screen.queryByText("URLs")).not.toBeInTheDocument();
    const close = within(dialog).getByRole("button", {name: "Cerrar adjuntos"});
    expect(close).toHaveFocus();
    fireEvent.click(close);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(attachedRow!).getByRole("button", {name: /^Acciones para/})).toHaveFocus();

    resetScenario("/?tab=transactions");
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    const plainRow = (await screen.findByText("Sobre-reembolso")).closest("li");
    fireEvent.click(within(plainRow!).getByRole("button", {name: /^Acciones para/}));
    expect(within(plainRow!).queryByRole("button", {name: /Ver adjuntos/})).not.toBeInTheDocument();
  });

  const expenseOne = {...movement, id: 51, kind: "expense", is_transfer: false, description: "Compra uno", refund_for_id: null, is_refund: false};
  const expenseTwo = {...movement, id: 52, kind: "expense", is_transfer: false, description: "Compra dos", refund_for_id: null, is_refund: false};
  const category = {id: 7, name: "Hogar", display_name: "Hogar", kind: "expense", color: "#d94841", active: true};
  const catBootstrap = {...bootstrap, categories: [category]} as BootstrapPayload;

  function chooseHomeCategory() {
    fireEvent.click(screen.getByRole("button", {name: "Acciones"}));
    fireEvent.click(screen.getByRole("button", {name: "Categorizar"}));
    const choices = within(screen.getByRole("group", {name: "Categorizar selección"}));
    const search = choices.getByPlaceholderText("Busca una categoría…");
    expect(search).toHaveFocus();
    expect(choices.queryByRole("option", {name: "Sin categoría"})).toBeNull();
    fireEvent.change(search, {target: {value: "Hog"}});
    const home = choices.getByRole("option", {name: "Hogar"});
    expect(home.tagName).toBe("BUTTON");
    fireEvent.click(home);
  }

  it("removes vanished rows from the bulk action without losing the visible selection", async () => {
    apiMock.transactions.mockResolvedValueOnce({...listPayload, count: 2, results: [expenseOne, expenseTwo]})
      .mockResolvedValue({...listPayload, results: [expenseTwo]});
    const props = {options, bootstrap: catBootstrap, onChanged: vi.fn(async () => undefined)};
    const {rerender} = render(<TransactionsView {...props} />);
    await screen.findByText("Compra uno");
    fireEvent.click(moreAction("Seleccionar"));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra uno"}));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra dos"}));
    rerender(<TransactionsView {...props} isActive={false} />);
    rerender(<TransactionsView {...props} />);
    await waitFor(() => expect(screen.queryByText("Compra uno")).toBeNull());
    expect(screen.getByRole("checkbox", {name: "Seleccionar Compra dos"})).toBeChecked();
    expect(screen.getByText("1 elegido")).toBeInTheDocument();
    chooseHomeCategory();
    fireEvent.click(screen.getByRole("button", {name: "Aplicar categoría"}));
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenCalledWith([52], 7));
    expect(await screen.findByText("1 movimiento recategorizado.")).toBeVisible();
    expect(apiMock.transactions).toHaveBeenCalledTimes(3);
  });

  it("does not restore focus a second time for a completed bulk action on return", async () => {
    apiMock.transactions.mockResolvedValue({...listPayload, results: [expenseOne]});
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [51]});
    const props = {options, bootstrap: catBootstrap, onChanged: vi.fn(async () => undefined)};
    const page = (active: boolean) => <>
      <button>Destino</button>
      <TransactionsView {...props} isActive={active} />
    </>;
    const {rerender} = render(page(true));
    await screen.findByText("Compra uno");
    fireEvent.click(moreAction("Seleccionar"));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra uno"}));
    chooseHomeCategory();
    fireEvent.click(screen.getByRole("button", {name: "Aplicar categoría"}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus());
    rerender(page(false));
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    await act(async () => rerender(page(true)));
    expect(destination).toHaveFocus();
  });

  it("supports Shift selection for bulk categorization", async () => {
    const expenseThree = {...expenseOne, id: 53, description: "Compra tres"};
    apiMock.transactions.mockResolvedValue({...listPayload, count: 3, results: [expenseOne, expenseTwo, expenseThree]});
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [51, 52, 53]});
    render(<TransactionsView options={options} bootstrap={catBootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Compra uno");
    fireEvent.click(moreAction("Seleccionar"));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra uno"}));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra tres"}), {shiftKey: true});
    expect(screen.getByRole("checkbox", {name: "Seleccionar Compra dos"})).toBeChecked();
    expect(screen.getByText("3 elegidos")).toBeInTheDocument();
    chooseHomeCategory();
    expect(screen.getByRole("button", {name: "Exportar"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Aplicar categoría"}));
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenCalledWith([51, 52, 53], 7));
    const toolbar = await screen.findByRole("region", {name: "Selección de movimientos"});
    expect(await within(toolbar).findByRole("status")).toHaveTextContent("3 movimientos recategorizados.");
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus();
    expect(screen.queryByRole("checkbox", {name: /Seleccionar Compra/})).not.toBeInTheDocument();
  });

  it("keeps selection available for retry after a categorization error", async () => {
    const bulkGate = deferred<{ok: true; updated: number[]; message: string}>();
    apiMock.transactions.mockResolvedValue({...listPayload, count: 2, results: [expenseOne, expenseTwo]});
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [51, 52], message: "Movimientos categorizados."});
    apiMock.bulkCategory.mockImplementationOnce(() => bulkGate.promise);
    render(<TransactionsView options={options} bootstrap={catBootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Compra uno");
    fireEvent.click(moreAction("Seleccionar"));
    const firstCheckbox = screen.getByRole("checkbox", {name: "Seleccionar Compra uno"});
    const secondCheckbox = screen.getByRole("checkbox", {name: "Seleccionar Compra dos"});
    expect(firstCheckbox).toHaveFocus();
    fireEvent.click(firstCheckbox);
    fireEvent.click(secondCheckbox);
    chooseHomeCategory();

    const apply = screen.getByRole("button", {name: "Aplicar categoría"});
    fireEvent.click(apply);
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenCalledOnce());
    expect(apply).toHaveAttribute("aria-busy", "true");
    expect(apply).toHaveAttribute("aria-disabled", "true");
    expect(apply).toHaveFocus();
    fireEvent.click(firstCheckbox);
    expect(firstCheckbox).toBeChecked();
    fireEvent.click(apply);
    expect(apiMock.bulkCategory).toHaveBeenCalledOnce();

    await act(async () => {
      bulkGate.reject(new Error("No se pudo recategorizar; inténtalo de nuevo."));
      await bulkGate.promise.catch(() => undefined);
    });
    const actionsToolbar = screen.getByRole("region", {name: "Acciones de selección"});
    expect(within(actionsToolbar).getByRole("alert")).toHaveTextContent("No se pudo recategorizar; inténtalo de nuevo.");
    expect(firstCheckbox).toBeChecked();
    expect(secondCheckbox).toBeChecked();
    expect(within(screen.getByRole("group", {name: "Categorizar selección"})).getByRole("combobox")).toHaveValue("Hogar");
    expect(apply).not.toHaveAttribute("aria-busy");
    expect(apply).toHaveFocus();
    expect(screen.queryByRole("button", {name: "Reintentar"})).not.toBeInTheDocument();

    fireEvent.click(apply);
    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenCalledTimes(2));
    const completedToolbar = await screen.findByRole("region", {name: "Selección de movimientos"});
    expect(await within(completedToolbar).findByRole("status")).toHaveTextContent("2 movimientos recategorizados.");
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus();
    expect(screen.queryByRole("checkbox", {name: /Seleccionar Compra/})).not.toBeInTheDocument();
  });

  it("reports local refresh failures after successful bulk categorization", async () => {
    apiMock.transactions.mockResolvedValueOnce({...listPayload, count: 2, results: [expenseOne, expenseTwo]})
      .mockRejectedValueOnce(new Error("No se pudo cargar el listado."))
      .mockResolvedValueOnce({...listPayload, results: [{...expenseOne, description: "Compra actualizada"}]});
    apiMock.bulkCategory.mockResolvedValue({ok: true, updated: [51, 52], message: "Movimientos categorizados."});
    render(<TransactionsView options={options} bootstrap={catBootstrap} onChanged={vi.fn(async () => undefined)} />);

    await screen.findByText("Compra uno");
    fireEvent.click(moreAction("Seleccionar"));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra uno"}));
    fireEvent.click(screen.getByRole("checkbox", {name: "Seleccionar Compra dos"}));
    chooseHomeCategory();
    fireEvent.click(screen.getByRole("button", {name: "Aplicar categoría"}));

    await waitFor(() => expect(apiMock.bulkCategory).toHaveBeenCalledWith([51, 52], 7));
    const failedRefreshToolbar = await screen.findByRole("region", {name: "Selección de movimientos"});
    expect(await within(failedRefreshToolbar).findByRole("alert")).toHaveTextContent("Los movimientos se recategorizaron, pero no se pudieron actualizar todos los datos.");
    expect(screen.getByRole("button", {name: "Más opciones de movimientos"})).toHaveFocus();
    expect(screen.queryByRole("checkbox", {name: /Seleccionar Compra/})).not.toBeInTheDocument();
    const results = within(screen.getByRole("region", {name: "Resultados del ledger"}));
    const readError = results.getByRole("alert");
    expect(readError).toHaveTextContent("No se pudo cargar el listado. Se muestran los resultados anteriores.");
    expect(results.getByText("Compra uno")).toBeVisible();
    fireEvent.click(within(readError).getByRole("button", {name: "Reintentar"}));
    expect(await results.findByText("Compra actualizada")).toBeVisible();
    expect(results.queryByRole("alert")).toBeNull();
    expect(apiMock.transactions).toHaveBeenCalledTimes(3);
    expect(apiMock.bulkCategory).toHaveBeenCalledOnce();
  });

  it("publishes an archive completed while hidden and refreshes the ledger only when it returns", async () => {
    resetScenario("/?tab=transactions&q=anterior");
    const archive = deferred<{ok: true}>();
    apiMock.archiveTransaction.mockReturnValueOnce(archive.promise);
    const props = {options, bootstrap, onChanged: vi.fn(async () => undefined), routeKey: window.location.href};
    const page = (active: boolean) => <div inert={!active}><TransactionsView {...props} isActive={active} /></div>;
    const {rerender} = render(page(true));
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Archivar Sobre-reembolso"}));
    window.history.replaceState({}, "", "/?tab=review");
    rerender(page(false));
    await act(async () => {archive.resolve({ok: true}); await archive.promise;});
    expect(props.onChanged).toHaveBeenCalledOnce();
    expect(apiMock.transactions).toHaveBeenCalledOnce();
    window.history.replaceState({}, "", props.routeKey);
    await act(async () => rerender(page(true)));
    expect(apiMock.transactions).toHaveBeenCalledTimes(2);
    expect(apiMock.transactions.mock.calls[1][0].get("q")).toBe("anterior");
  });

  it("uses the committed transaction URL when a write completes before the next render", async () => {
    resetScenario("/?tab=transactions&q=anterior");
    const archive = deferred<{ok: true}>();
    apiMock.archiveTransaction.mockReturnValueOnce(archive.promise);
    render(<TransactionsView options={options} bootstrap={bootstrap} routeKey={window.location.href} onChanged={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Archivar Sobre-reembolso"}));
    window.history.replaceState({}, "", "/?tab=transactions&q=actual&page=2");
    await act(async () => {archive.resolve({ok: true}); await archive.promise;});
    const params = apiMock.transactions.mock.calls[1][0] as URLSearchParams;
    expect(params.get("q")).toBe("actual");
    expect(params.get("page")).toBe("2");
  });

  it("refreshes the current search when an archive finishes after the filter changes", async () => {
    resetScenario("/?tab=transactions&q=anterior");
    const archive = deferred<{ok: true}>();
    apiMock.archiveTransaction.mockReturnValueOnce(archive.promise);
    apiMock.transactions.mockImplementation(async (params: URLSearchParams) =>
      params.get("q") === "actual" ? payloadWithDescription("Resultado actual") : listPayload,
    );
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Archivar Sobre-reembolso"}));
    expect(apiMock.archiveTransaction).toHaveBeenCalledWith(41);

    fireEvent.change(screen.getByRole("searchbox"), {target: {value: "actual"}});
    await screen.findByText("Resultado actual");
    await act(async () => { archive.resolve({ok: true}); await archive.promise; });

    expect(apiMock.transactions).toHaveBeenCalledTimes(3);
    expect(apiMock.transactions.mock.calls[2][0].get("q")).toBe("actual");
    expect(screen.getByText("Resultado actual")).toBeInTheDocument();
    expect(screen.getByRole("searchbox")).toHaveValue("actual");
  });

  it.each(["on focus", "after focus"])("moves focus after archiving and opens the next menu %s", async (timing) => {
    const first = {...movement, id: 41, description: "Fila para archivar"};
    const second = {...movement, id: 42, description: "Fila siguiente"};
    apiMock.transactions.mockResolvedValueOnce({...listPayload, count: 2, results: [first, second]})
      .mockResolvedValueOnce({...listPayload, count: 1, results: [second]})
      .mockResolvedValueOnce({...listPayload, count: 0, results: []});
    apiMock.archiveTransaction.mockResolvedValue({ok: true});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Fila para archivar");

    fireEvent.click(screen.getByRole("button", {name: "Acciones para Fila para archivar"}));
    const nextRowAction = screen.getByRole("button", {name: "Acciones para Fila siguiente"});
    const nextRow = nextRowAction.closest(".ui-statement-ledger__row")!;
    if (timing === "on focus") {
      nextRow.addEventListener("focus", () => nextRowAction.click(), {once: true});
    }
    fireEvent.click(screen.getByRole("button", {name: "Archivar Fila para archivar"}));
    await waitFor(() => expect(nextRow).toHaveFocus());

    if (timing === "after focus") fireEvent.click(nextRowAction);
    expect(nextRowAction).toHaveAttribute("aria-expanded", "true");
    fireEvent.click(screen.getByRole("button", {name: "Archivar Fila siguiente"}));
    const emptyState = await screen.findByRole("region", {name: "No hay movimientos para mostrar."});
    await waitFor(() => expect(emptyState).toHaveFocus());
  });

  it("keeps the filters and focus when a linked refund prevents archiving", async () => {
    resetScenario(januaryReport);
    apiMock.archiveTransaction.mockRejectedValue(new Error("No puedes archivar una compra con reembolsos vinculados."));
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Sobre-reembolso"}));
    const blockedArchive = screen.getByRole("button", {name: "Archivar Sobre-reembolso"});
    fireEvent.click(blockedArchive);
    await waitFor(() => expect(apiMock.archiveTransaction).toHaveBeenCalledWith(41));
    const blockedResults = screen.getByRole("region", {name: "Resultados del ledger"});
    expect(await within(blockedResults).findByRole("alert")).toHaveTextContent("No puedes archivar una compra con reembolsos vinculados.");
    expect(screen.queryByRole("button", {name: "Reintentar"})).not.toBeInTheDocument();
    expect(blockedArchive).toHaveFocus();
    expect(screen.getByText("Sobre-reembolso")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: /Quitar filtro Reembolsos: Por fecha de compra/})).toBeEnabled();
    expect(screen.getByRole("searchbox")).toBeEnabled();
  });

  it("suppresses duplicate archives while pending and permits retry after failure", async () => {
    const archiveGate = deferred<{ok: true}>();
    apiMock.archiveTransaction.mockImplementationOnce(() => archiveGate.promise).mockResolvedValueOnce({ok: true});
    apiMock.transactions.mockResolvedValueOnce(listPayload).mockResolvedValueOnce({...listPayload, count: 0, results: []});
    render(<TransactionsView options={options} bootstrap={bootstrap} onChanged={vi.fn(async () => undefined)} />);
    await screen.findByText("Sobre-reembolso");

    const row = document.querySelector(".ui-statement-ledger__row") as HTMLElement;
    fireEvent.click(screen.getByRole("button", {name: "Acciones para Sobre-reembolso"}));
    fireEvent.click(screen.getByRole("button", {name: "Archivar Sobre-reembolso"}));
    await waitFor(() => expect(apiMock.archiveTransaction).toHaveBeenCalledOnce());
    expect(row).toHaveAttribute("aria-busy", "true");
    const archive = screen.getByRole("button", {name: "Archivar Sobre-reembolso"});
    expect(archive).toHaveFocus();
    expect(archive).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(archive);
    expect(apiMock.archiveTransaction).toHaveBeenCalledOnce();
    expect(archive).toHaveFocus();

    await act(async () => {
      archiveGate.reject(new Error("No se pudo archivar; inténtalo de nuevo."));
      await archiveGate.promise.catch(() => undefined);
    });
    const results = screen.getByRole("region", {name: "Resultados del ledger"});
    expect(await within(results).findByRole("alert")).toHaveTextContent("No se pudo archivar; inténtalo de nuevo.");
    expect(row).toBeInTheDocument();
    expect(row).not.toHaveAttribute("aria-busy");
    expect(archive).toHaveFocus();

    fireEvent.click(archive);
    const finalEmpty = await screen.findByRole("region", {name: "No hay movimientos para mostrar."});
    await waitFor(() => expect(finalEmpty).toHaveFocus());
    expect(document.querySelector(".view-stack > .sr-status")).toHaveTextContent("Movimiento archivado.");
    expect(apiMock.archiveTransaction).toHaveBeenCalledTimes(2);
  });
});
