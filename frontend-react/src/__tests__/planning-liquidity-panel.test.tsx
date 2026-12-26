import {act, fireEvent, render, screen} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {PlanningLiquidityPanel} from "../features/planning/PlanningLiquidityPanel";
import type {Account} from "../shared/model/accounts";
import type {LiquidityAccountForecast, LiquidityCashflow, LiquidityDailyPoint, LiquidityForecast} from "../shared/model/planning";

const apiMock = vi.hoisted(() => ({liquidity: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: apiMock}));

const today = "2026-07-16";
const nextDay = "2026-07-17";

const account = {
  id: 2,
  name: "Cuenta diaria E2E",
  kind: "bank",
  kind_display: "Cuenta bancaria",
  balance: 0,
  opening_balance: 0,
  color: "#3478F6",
  active: true,
  bank_link: null,
} as Account;

const cashflow = (sourceId: number, date: string, description: string, amount: number, state: LiquidityCashflow["state"] = "confirmed"): LiquidityCashflow => ({
  date,
  account_id: account.id,
  kind: "expense",
  state,
  amount,
  signed_amount: -amount,
  description,
  origin: state === "confirmed" ? "manual" : "recurring",
  source_id: sourceId,
  transfer_group: "",
});

const dailyPoint = (date: string, opening: number, closing: number, cashflows: LiquidityCashflow[] = []): LiquidityDailyPoint => ({
  date,
  opening_balance: opening,
  closing_balance: closing,
  confirmed_net_cashflow: cashflows.filter((flow) => flow.state === "confirmed").reduce((sum, flow) => sum + flow.signed_amount, 0),
  forecast_net_cashflow: cashflows.filter((flow) => flow.state !== "confirmed").reduce((sum, flow) => sum + flow.signed_amount, 0),
  confirmed_income: 0,
  confirmed_expense: cashflows.filter((flow) => flow.state === "confirmed").reduce((sum, flow) => sum + flow.amount, 0),
  confirmed_transfer_net: 0,
  forecast_income: 0,
  forecast_expense: cashflows.filter((flow) => flow.state !== "confirmed").reduce((sum, flow) => sum + flow.amount, 0),
  forecast_transfer_net: 0,
  cashflows,
});

const forecastAccount = (overrides: Partial<LiquidityAccountForecast> = {}): LiquidityAccountForecast => ({
  account_id: account.id,
  name: account.name,
  status: "known",
  starting_balance: -20,
  provenance: {kind: "ledger", cut_date: today},
  unknown_reasons: [],
  starting_adjustments: [],
  minimum_balance: -20,
  minimum_date: today,
  first_deficit_date: today,
  daily_series: [dailyPoint(today, -20, -20)],
  ...overrides,
});

const forecast = (selected: LiquidityAccountForecast): LiquidityForecast => ({
  date_from: today,
  date_to: nextDay,
  currency: "EUR",
  status: selected.status,
  accounts: [selected],
  starting_balance: selected.starting_balance,
  daily_series: selected.daily_series,
  minimum_balance: selected.minimum_balance,
  minimum_date: selected.minimum_date,
  first_deficit_date: selected.first_deficit_date,
  assumptions: [],
});

const routeKey = `http://localhost/?tab=planning&liquidity_account=${account.id}&liquidity_from=${today}&liquidity_to=${nextDay}&liquidity_scenario=base`;

function renderForecast(selected: LiquidityAccountForecast) {
  apiMock.liquidity.mockResolvedValueOnce(forecast(selected));
  return render(<PlanningLiquidityPanel today={today} accounts={[account]} routeKey={routeKey} navigate={vi.fn()} />);
}

beforeEach(() => {
  apiMock.liquidity.mockReset();
});

function openFilters() {
  const button = screen.getByRole("button", {name: "Cambiar cuenta, fechas y escenario"});
  fireEvent.click(button);
  expect(screen.getByRole("dialog", {name: "Previsión diaria"})).toBeVisible();
  return button;
}

describe("PlanningLiquidityPanel", () => {
  it("keeps the forecast draft on close and reads only on request", async () => {
    apiMock.liquidity.mockResolvedValue(forecast(forecastAccount()));
    render(<PlanningLiquidityPanel today={today} accounts={[account]} routeKey="/?tab=planning" navigate={vi.fn()} />);
    expect(screen.queryByLabelText("Cuenta de liquidez")).toBeNull();
    const button = openFilters();
    fireEvent.change(screen.getByLabelText("Escenario de liquidez"), {target: {value: "conservador"}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar ajustes de previsión"}));
    expect(button).toHaveFocus();
    expect(screen.getByText(/Sin ingresos previstos/)).toBeVisible();
    expect(apiMock.liquidity).not.toHaveBeenCalled();
    openFilters();
    expect(screen.getByLabelText("Escenario de liquidez")).toHaveValue("conservador");
    fireEvent.click(screen.getByRole("button", {name: "Calcular"}));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(button).toHaveFocus();
    expect(apiMock.liquidity).toHaveBeenCalledOnce();
    await screen.findByText(/Primer déficit:/);
  });

  it("aborts an abandoned request and ignores its result even after returning to the same range", async () => {
    let finish!: (value: LiquidityForecast) => void;
    apiMock.liquidity.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}))
      .mockResolvedValueOnce(forecast(forecastAccount({first_deficit_date: null, starting_balance: 5, minimum_balance: 5})));
    const view = render(<PlanningLiquidityPanel today={today} accounts={[account]} routeKey={routeKey} navigate={vi.fn()} />);
    const signal = apiMock.liquidity.mock.calls[0][3] as AbortSignal;
    expect(signal.aborted).toBe(false);
    openFilters();
    const scenario = screen.getByLabelText("Escenario de liquidez");
    fireEvent.change(scenario, {target: {value: "conservador"}});
    expect(signal.aborted).toBe(true);
    fireEvent.change(scenario, {target: {value: "base"}});
    await screen.findByText(/No se prevé saldo negativo/);
    await act(async () => finish(forecast(forecastAccount())));
    expect(screen.queryByText(/Primer déficit:/)).not.toBeInTheDocument();
    expect(apiMock.liquidity).toHaveBeenCalledTimes(2);
    const active = apiMock.liquidity.mock.calls[1][3] as AbortSignal;
    view.unmount();
    expect(active.aborted).toBe(true);
  });

  it("rejects normalized impossible dates and dates outside the inclusive 90-day window", async () => {
    const end = new Date(today);
    end.setUTCDate(end.getUTCDate() + 90);
    const route = (to: string) => <PlanningLiquidityPanel today={today} accounts={[account]} routeKey={routeKey.replace(nextDay, to)} navigate={vi.fn()} />;
    const view = render(route("2026-02-30"));
    expect(screen.getByRole("alert")).toHaveTextContent("Indica fechas válidas");
    view.rerender(route(end.toISOString().slice(0, 10)));
    expect(screen.getByRole("alert")).toHaveTextContent("máximo 90 días");
    expect(apiMock.liquidity).not.toHaveBeenCalled();
    end.setUTCDate(end.getUTCDate() - 1);
    apiMock.liquidity.mockResolvedValueOnce(forecast(forecastAccount()));
    view.rerender(route(end.toISOString().slice(0, 10)));
    await screen.findByText(/Primer déficit:/);
    expect(apiMock.liquidity).toHaveBeenCalledOnce();
  });

  it("keeps plan parameters on day changes and exposes only the intended filters on recurrent links", async () => {
    const navigate = vi.fn();
    const flow = cashflow(10, nextDay, "Privado", 12, "forecast");
    const selected = forecastAccount({daily_series: [dailyPoint(today, -20, -20), dailyPoint(nextDay, -20, -32, [flow])]});
    apiMock.liquidity.mockResolvedValueOnce(forecast(selected));
    const key = routeKey + "&budget_category=9&__appEntry=2";
    render(<PlanningLiquidityPanel today={today} accounts={[account]} routeKey={key} navigate={navigate} />);
    await screen.findByText(/Primer déficit:/);
    fireEvent.click(screen.getByRole("button", {name: /Ver detalle diario/}));
    fireEvent.click(document.querySelectorAll(".planning-liquidity-table-wrap button")[1]);
    const day = navigate.mock.calls[0][1];
    expect(day.history).toBe("replace");
    expect(day.search.get("liquidity_day")).toBe(nextDay);
    expect(day.search.get("budget_category")).toBe("9");
    expect(day.search.has("__appEntry")).toBe(false);
    const link = screen.getByText("Ver recurrente");
    expect(link.getAttribute("href")).not.toMatch(/Privado|budget_category|__appEntry/);
    fireEvent.click(link);
    expect(screen.queryByRole("dialog", {name: "Cierres diarios"})).toBeNull();
    expect(navigate).toHaveBeenLastCalledWith("planning", expect.objectContaining({hash: "#planning-recurring-10", history: "push"}));
    expect(navigate.mock.calls[1][1].search.get("liquidity_day")).toBe(nextDay);
    expect(apiMock.liquidity).toHaveBeenCalledOnce();
  });

  it.each([false, true])("loads a saved default range when entering from an unsubmitted route (edited %s)", async (edited) => {
    const props = {today, accounts: [account], navigate: vi.fn()};
    const route = "http://localhost/?tab=planning";
    const panel = render(<PlanningLiquidityPanel {...props} routeKey={route} />);
    expect(apiMock.liquidity).not.toHaveBeenCalled();
    openFilters();
    const end = (screen.getByLabelText("Hasta") as HTMLInputElement).value;
    if (edited) fireEvent.change(screen.getByLabelText("Escenario de liquidez"), {target: {value: "conservador"}});
    apiMock.liquidity.mockResolvedValue(forecast(forecastAccount()));
    panel.rerender(<PlanningLiquidityPanel {...props} routeKey={routeKey.replace(nextDay, end)} />);
    expect(screen.getByLabelText("Escenario de liquidez")).toHaveValue("base");
    expect(apiMock.liquidity).toHaveBeenCalledOnce();
    expect(await screen.findByText("El saldo ya estaba por debajo de cero al inicio del rango.")).toBeInTheDocument();
  });

  it("shows charges on the first day of a deficit", async () => {
    const charges = [cashflow(1, today, "Alquiler", 60), cashflow(2, today, "Factura", 20)];
    renderForecast(forecastAccount({daily_series: [dailyPoint(today, -20, -100, charges)]}));
    expect(await screen.findByText("El saldo ya estaba por debajo de cero al inicio del rango.")).toBeInTheDocument();
    expect(document.querySelectorAll(".planning-liquidity-causes li")).toHaveLength(2);
  });

  it("explains an opening deficit with no charges", async () => {
    renderForecast(forecastAccount());
    expect(await screen.findByText("El saldo ya estaba por debajo de cero al inicio del rango.")).toBeInTheDocument();
    expect(screen.queryByText(/No hay cargos previstos que expliquen/)).not.toBeInTheDocument();
    expect(document.querySelectorAll(".planning-liquidity-causes li")).toHaveLength(0);
  });

  it("keeps later charges in the detail for their own day", async () => {
    const laterCharge = cashflow(3, nextDay, "Factura médica", 25, "forecast");
    renderForecast(forecastAccount({daily_series: [dailyPoint(today, -20, -20), dailyPoint(nextDay, -20, -45, [laterCharge])]}));
    expect(await screen.findByText("El saldo ya estaba por debajo de cero al inicio del rango.")).toBeInTheDocument();
    expect(document.querySelectorAll(".planning-liquidity-causes li")).toHaveLength(0);
    const show = screen.getByRole("button", {name: /Ver detalle diario/});
    expect(screen.queryByRole("table")).toBeNull();
    fireEvent.click(show);
    expect(screen.getByRole("dialog", {name: "Cierres diarios"})).toBeVisible();
    const rows = document.querySelectorAll(".planning-liquidity-table-wrap tbody tr");
    fireEvent.click(rows[1]?.querySelector("button") as HTMLButtonElement);
    expect(await screen.findByText("Factura médica")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar detalle diario"}));
    expect(show).toHaveFocus();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it.each<[string, Partial<LiquidityAccountForecast>]>([
    ["starting", {starting_balance: null}],
    ["minimum", {minimum_balance: null}],
    ["closing", {daily_series: [{...dailyPoint(today, 15, 15), closing_balance: null}]}],
  ])("treats a missing %s balance as unknown even when the response is marked known", async (_, missing) => {
    renderForecast(forecastAccount(missing));
    expect(await screen.findByText(/Primer déficit|No se puede calcular el saldo/)).toHaveTextContent("No se puede calcular el saldo.");
    expect(screen.queryByText(/Saldo mínimo|Primer déficit|0,00/)).toBeNull();
    expect(screen.queryByRole("button", {name: /^Ver detalle diario/})).toBeNull();
    expect(screen.queryByRole("table", {hidden: true})).toBeNull();
  });

  it("does not invent a zero balance without a verified starting point", async () => {
    renderForecast(forecastAccount({
      status: "unknown",
      starting_balance: null,
      minimum_balance: null,
      minimum_date: null,
      first_deficit_date: null,
      unknown_reasons: ["no_verified_balance_cut"],
      daily_series: [],
    }));
    expect(await screen.findByText("No se puede calcular el saldo.")).toBeInTheDocument();
    expect(screen.getByText("No hay un saldo inicial verificable para esta cuenta.")).toBeInTheDocument();
    expect(screen.queryByText(/0,00/)).not.toBeInTheDocument();
    apiMock.liquidity.mockResolvedValueOnce(forecast(forecastAccount()));
    fireEvent.click(screen.getByRole("button", {name: "Volver a comprobar"}));
    expect(await screen.findByText(/Primer déficit:/)).toBeInTheDocument();
    expect(apiMock.liquidity).toHaveBeenCalledTimes(2);
  });

  it("retries an initial forecast failure", async () => {
    apiMock.liquidity.mockRejectedValueOnce(new Error("Fallo simulado de la previsión."))
      .mockResolvedValueOnce(forecast(forecastAccount()));
    render(<PlanningLiquidityPanel today={today} accounts={[account]} routeKey={routeKey} navigate={vi.fn()} />);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Fallo simulado de la previsión.");
    expect(alert).toHaveTextContent("No se muestra una previsión guardada.");
    expect(screen.queryByText(/Primer déficit|Saldo mínimo/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText(/Primer déficit:/)).toBeInTheDocument();
    expect(apiMock.liquidity).toHaveBeenCalledTimes(2);
  });

  it("hides the previous deficit after a failed refresh and shows the new forecast on retry", async () => {
    renderForecast(forecastAccount());
    expect(await screen.findByText(/Primer déficit:/)).toBeVisible();
    apiMock.liquidity.mockRejectedValueOnce(new Error("Sin conexión."))
      .mockResolvedValueOnce(forecast(forecastAccount({
        starting_balance: 5, minimum_balance: 5, first_deficit_date: null, daily_series: [dailyPoint(today, 5, 5)],
      })));
    fireEvent.click(screen.getByRole("button", {name: "Actualizar previsión"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Sin conexión.");
    expect(screen.queryByText(/Primer déficit|Saldo mínimo|por debajo de cero/)).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByText(/No se prevé saldo negativo/)).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(apiMock.liquidity).toHaveBeenCalledTimes(3);
  });

  it("restores the selected day without a second read and keeps unsubmitted changes", async () => {
    const accounts = [account];
    const navigate = vi.fn();
    const panel = (key: string) => <PlanningLiquidityPanel today={today} accounts={accounts} routeKey={key} navigate={navigate} />;
    apiMock.liquidity.mockResolvedValue(forecast(forecastAccount({
      daily_series: [dailyPoint(today, -20, -20), dailyPoint(nextDay, -20, -20)],
    })));
    const view = render(panel(routeKey));
    await screen.findByText(/Primer déficit:/);
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(panel(routeKey + "&liquidity_day=" + nextDay));
    const buttons = document.querySelectorAll(".planning-liquidity-table-wrap tbody button");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[1]).toHaveFocus();
    view.rerender(panel(routeKey + "&liquidity_day=" + nextDay + "#planning-recurring-10"));
    expect(screen.queryByRole("dialog")).toBeNull();
    openFilters();
    const scenario = screen.getByLabelText("Escenario de liquidez");
    fireEvent.change(scenario, {target: {value: "conservador"}});
    view.rerender(panel(routeKey));
    expect(scenario).toHaveValue("conservador");
    fireEvent.click(screen.getByRole("button", {name: "Cerrar ajustes de previsión"}));
    expect(screen.queryByText(/Primer déficit:/)).not.toBeInTheDocument();
    expect(apiMock.liquidity).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", {name: "Actualizar previsión"}));
    view.rerender(panel(routeKey.replace("base", "conservador")));
    await screen.findByText(/Primer déficit:/);
    expect(apiMock.liquidity).toHaveBeenCalledTimes(2);
  });

  it("selects the new first deficit after refreshing the same date range", async () => {
    renderForecast(forecastAccount());
    await screen.findByText("El saldo ya estaba por debajo de cero al inicio del rango.");
    apiMock.liquidity.mockResolvedValueOnce(forecast(forecastAccount({
      starting_balance: 10,
      first_deficit_date: nextDay,
      minimum_date: nextDay,
      daily_series: [dailyPoint(today, 10, 10), dailyPoint(nextDay, 10, -20, [cashflow(4, nextDay, "Seguro", 30)])],
    })));
    fireEvent.click(screen.getByRole("button", {name: "Actualizar previsión"}));
    await screen.findByText("Seguro", {selector: ".planning-liquidity-causes strong"});
    fireEvent.click(screen.getByRole("button", {name: /Ver detalle diario/}));
    const buttons = document.querySelectorAll(".planning-liquidity-table-wrap tbody button");
    expect(buttons[0]).toHaveAttribute("aria-pressed", "false");
    expect(buttons[1]).toHaveAttribute("aria-pressed", "true");
    expect(buttons[1]).toHaveFocus();
  });
});
