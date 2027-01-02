import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {useEffect} from "react";
import {StatisticsView} from "../features/statistics/StatisticsView";
import {StatisticsInsightsPanel} from "../features/statistics/components/StatisticsInsights";
import {setPrivacyMode, todayInputValue} from "../format";
import type {MonthStatisticsPayload, StatisticsPayload, StatisticsPeriod} from "../features/statistics/types";
import {clearOfflineData} from "../shared/api/client";
import {navigateRoute} from "../shared/lib/navigation";

const apiMock = vi.hoisted(() => ({
  statistics: vi.fn(),
  monthStatistics: vi.fn(),
  monthlyClose: vi.fn(),
}));

const chart = vi.hoisted(() => ({connect: vi.fn(), disconnect: vi.fn(), renderLine: vi.fn(), renderDonut: vi.fn()}));
vi.mock("../features/statistics/api", () => ({statisticsApi: apiMock}));
vi.mock("../features/statistics/charts/FinanceLineChart", () => ({
  FinanceLineChart: ({title}: {title: string}) => {
    chart.renderLine();
    useEffect(() => {
      chart.connect();
      return () => {chart.disconnect();};
    }, []);
    return <div data-testid="finance-chart">{title}</div>;
  },
  ChartLegendInline: ({hasPartialPeriod}: {hasPartialPeriod?: boolean}) => <div>Ingresos · Gasto neto{hasPartialPeriod ? <span className="legend-chip partial">Mes parcial</span> : null}</div>,
}));
vi.mock("../features/statistics/charts/CategoryDonut", () => ({
  CategoryDonut: () => {
    chart.renderDonut();
    return <div data-testid="category-donut" />;
  },
}));

const summary = {
  income: 2_000,
  net_expense: 1_100,
  refunds_applied: 100,
  analytical_result: 900,
  savings_rate: 45,
};

const reportStart = (period: StatisticsPeriod) => period === "custom" ? "2026-01-01" : "2025-08-01";
const reportEnd = "2026-07-13";

const report = (period: StatisticsPeriod = "12", basis: "analytics" | "all" = "analytics"): StatisticsPayload => ({
  scope: {
    period,
    basis,
    basis_label: basis === "analytics" ? "Categorías analíticas" : "Todas las categorías",
    date_from: reportStart(period),
    date_to: reportEnd,
    label: period === "custom" ? "01/01/2026–13/07/2026" : `${period} meses hasta hoy`,
    is_partial: true,
  },
  summary,
  activity_status: "recorded",
  comparison: {
    scope: {date_from: "2024-08-19", date_to: "2025-07-31", label: "periodo anterior"},
    previous_activity_status: "recorded",
    is_comparable: true,
    previous: {...summary, income: 1_800, analytical_result: 700},
    changes: {
      income: {amount: 200, percentage: 11.1},
      net_expense: {amount: 0, percentage: 0},
      analytical_result: {amount: 200, percentage: 28.6},
      savings_rate: {percentage_points: 6.1},
    },
    category_drivers: [{
      family_id: 4,
      family_name: "Hogar",
      current_net_expense: 1_100,
      previous_net_expense: 900,
      change: 200,
      current_movements_url: "/?tab=transactions&date_from=2025-08-01&category_family=4",
      previous_movements_url: "/?tab=transactions&date_to=2025-07-31&category_family=4",
    }],
    category_variations: [{
      family_id: 4,
      family_name: "Hogar",
      current_net_expense: 1_100,
      previous_net_expense: 900,
      change: 200,
      percentage: 22.2,
      current_movements_url: "/?tab=transactions&date_from=2025-08-01&category_family=4",
      previous_movements_url: "/?tab=transactions&date_to=2025-07-31&category_family=4",
    }],
  },
  monthly_series: [{
    month: "2026-06",
    activity_status: "recorded",
    date_from: "2026-06-01",
    date_to: "2026-06-30",
    ...summary,
    is_partial: false,
    is_complete: true,
    detail_url: `/api/statistics/2026/6/?basis=${basis}&date_from=${reportStart(period)}&date_to=${reportEnd}`,
    movements_url: "/?tab=transactions&date_from=2026-06-01&date_to=2026-06-30",
  }],
  categories: [{
    family_id: 4,
    family_name: "Hogar",
    color: "#2563a8",
    gross_expense: 1_200,
    refunds_applied: 100,
    net_expense: 1_100,
    percentage: 100,
    movements_url: "/?tab=transactions&category_family=4",
    subcategories: [{
      category_id: 7,
      name: "Suministros",
      gross_expense: 1_200,
      refunds_applied: 100,
      net_expense: 1_100,
      percentage_of_family: 100,
      movements_url: "/?tab=transactions&category_family=4&category=7",
    }],
  }],
  coverage: {
    imports: {status: "pending", pending_count: 2, last_activity_at: "2026-07-13T09:30:00Z"},
    banking: {status: "not_configured", pending_count: 0, last_synced_at: null},
  },
  basis_reconciliation: {
    excluded_summary: {income: 0, net_expense: 85, analytical_result: -85},
    excluded_categories: [{
      family_id: 9,
      family_name: "Personal",
      net_expense: 85,
      movements_url: "/?tab=transactions&category_family=9",
    }],
  },
  analysis: {
    merchants: [{description: "Mercado", net_expense: 600, transaction_count: 4, last_date: "2026-07-10", active_months: 3, typical_monthly_expense: 200, percentage: 54.5, movements_url: "/?tab=transactions&description=Mercado"}],
    recurring: [{description: "Mercado", net_expense: 600, transaction_count: 4, last_date: "2026-07-10", active_months: 3, typical_monthly_expense: 200, percentage: 54.5, movements_url: "/?tab=transactions&description=Mercado"}],
    category_matrix: {
      months: [{month: "2026-05", is_partial: true, activity_status: "recorded"}, {month: "2026-06", is_partial: false, activity_status: "recorded"}],
      rows: [{family_id: 4, family_name: "Hogar", net_expense: 1_100, values: [
        {month: "2026-05", net_expense: 0, movements_url: "/?tab=transactions&category_family=4&month=5"},
        {month: "2026-06", net_expense: 1_100, movements_url: "/?tab=transactions&category_family=4"},
      ]}],
    },
  },
  data_quality: {
    uncategorized: {count: 1, net_expense: 20, movements_url: "/?tab=transactions&category_family=uncategorized"},
    transfers_excluded: {count: 2},
    possible_bank_transfers: {count: 1},
    basis,
  },
});

const monthReport: MonthStatisticsPayload = {
  scope: {
    selected_month: "2026-06",
    basis: "analytics",
    basis_label: "Categorías analíticas",
    date_from: "2026-06-01",
    date_to: "2026-06-30",
    label: "junio de 2026",
    is_partial: false,
  },
  activity_status: "recorded",
  summary,
  daily_series: [{date: "2026-06-03", ...summary}],
  categories: report().categories,
  movements_url: "/?tab=transactions&date_from=2026-06-01&date_to=2026-06-30",
  insights: {
    rhythm: {
      comparison_months: 6,
      points: [{
        date: "2026-06-03",
        income: 700,
        net_expense: 240,
        analytical_result: 460,
        median_income: 600,
        median_net_expense: 210,
        median_analytical_result: 390,
        movements_url: "/?tab=transactions&date_from=2026-06-03&date_to=2026-06-03&statistics_attribution=report",
      }],
    },
    spikes: {
      comparison_months: 6,
      available_sample_months: 6,
      minimum_sample_size: 3,
      items: [{
        family_id: 4,
        family_name: "Hogar",
        current_net_expense: 240,
        median_net_expense: 120,
        increase_percentage: 100,
        movements_url: "/?tab=transactions&date_from=2026-06-01&category_family=4",
      }],
    },
  },
};

function resetScenario(url = "/?tab=statistics") {
  cleanup();
  apiMock.statistics.mockReset();
  apiMock.monthStatistics.mockReset();
  apiMock.monthlyClose.mockReset();
  setPrivacyMode(false);
  window.history.replaceState({}, "", url);
  apiMock.statistics.mockImplementation((params: URLSearchParams) => Promise.resolve(report(
    (params.get("period") || "12") as StatisticsPeriod,
    params.get("basis") === "all" ? "all" : "analytics",
  )));
  apiMock.monthStatistics.mockResolvedValue(monthReport);
}

describe("StatisticsView", () => {
  beforeEach(() => {
    resetScenario();
  });

  it("switches the reported breakdown in place without reloading the report or monthly chart", async () => {
    const data = report();
    data.income_categories = [
      {family_id: 8, family_name: "Nómina", income: 1500, percentage: 75, movements_url: "/?tab=transactions&kind=income&category_family=8&date_from=2026-01-01"},
      {family_id: null, family_name: "Sin categoría", income: 500, percentage: 25, movements_url: "/?tab=transactions&kind=income&category_family=uncategorized"},
    ];
    data.movements_url = "/?tab=transactions&analytics=included&statistics_attribution=report";
    apiMock.statistics.mockResolvedValueOnce(data);
    const {container} = render(<StatisticsView />);
    const selector = within(await screen.findByRole("group", {name: "Analizar por categoría"}));
    const expenses = selector.getByRole("button", {name: "Gastos", pressed: true});
    const income = selector.getByRole("button", {name: "Ingresos", pressed: false});
    const summary = screen.getByRole("region", {name: "Resultado del periodo"});
    expect(summary).toHaveTextContent("-1100,00");
    const summaryBefore = summary.textContent;
    const route = window.location.href;
    chart.renderLine.mockClear();
    const expensesLink = () => screen.getByRole("link", {name: /Hogar.*100 %/});
    expect(expensesLink()).toHaveAttribute("href", data.categories[0].movements_url);
    expect(container.querySelector(".category-summary-table table")).toBeNull();
    fireEvent.click(income);
    expect(income).toHaveAttribute("aria-pressed", "true");
    const categories = within(screen.getByRole("region", {name: "Ingresos por categoría"}));
    expect(categories.getByRole("link", {name: /Nómina.*75 %/})).toHaveAttribute("href", data.income_categories[0].movements_url);
    expect(categories.getByRole("link", {name: /Sin categoría.*25 %/})).toHaveAttribute("href", data.income_categories[1].movements_url);
    expect(categories.getByRole("link", {name: "Ver todos los movimientos"})).toHaveAttribute("href", data.movements_url);
    const incomeSummary = screen.getByRole("region", {name: "Resultado del periodo"});
    expect(incomeSummary).toBeVisible();
    expect(incomeSummary.textContent).toBe(summaryBefore);
    fireEvent.click(expenses);
    expect(expensesLink()).toHaveAttribute("href", data.categories[0].movements_url);
    expect(window.location.href).toBe(route);
    expect(apiMock.statistics).toHaveBeenCalledTimes(1);
    expect(chart.renderLine).not.toHaveBeenCalled();
    const breakdown = screen.getByRole("button", {name: /Importes exactos y subcategorías/});
    fireEvent.click(breakdown);
    const sheet = await screen.findByRole("dialog", {name: "Gastos del periodo"});
    expect(within(sheet).getByRole("table", {name: "Distribución del periodo por familias principales"})).toBeInTheDocument();
    expect(within(sheet).getByRole("button", {name: "Familias"})).toHaveFocus();
    fireEvent.click(within(sheet).getByRole("button", {name: "Subcategorías"}));
    expect(within(sheet).queryByRole("table")).toBeNull();
    expect(within(sheet).getByRole("link", {name: "Suministros"})).toHaveAttribute("href", data.categories[0].subcategories[0].movements_url);
    expect(sheet).toHaveTextContent("1200,00 € bruto − 100,00 € reembolsado = 1100,00 € neto");
    fireEvent(sheet, new Event("cancel", {cancelable: true}));
    expect(breakdown).toHaveFocus();
    expect(container.querySelector("details, summary, dialog")).toBeNull();
  });

  it("distinguishes an older offline report from recorded activity with no income", async () => {
    render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Ingresos"}));
    expect(screen.getByText("Este informe no incluye el desglose por categoría.")).toBeInTheDocument();
    expect(screen.queryByText("No hay ingresos en este periodo.")).not.toBeInTheDocument();
    resetScenario();
    const data = report();
    data.income_categories = [];
    data.summary = {...data.summary, income: 0, analytical_result: -1100, savings_rate: null};
    apiMock.statistics.mockResolvedValueOnce(data);
    render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Ingresos"}));
    expect(screen.getByText("No hay ingresos en este periodo.")).toBeInTheDocument();
    expect(screen.queryByRole("navigation", {name: "Abrir movimientos por familia principal"})).not.toBeInTheDocument();
  });

  it("only mounts the remaining category links when requested and keeps every drill-down", async () => {
    const data = report();
    data.income_categories = Array.from({length: 19}, (_, index) => ({
      family_id: index + 10, family_name: `Familia ${index + 1}`, income: 200, percentage: 10,
      movements_url: `/?tab=transactions&kind=income&category_family=${index + 10}`,
    }));
    apiMock.statistics.mockResolvedValueOnce(data);
    const {container} = render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Ingresos"}));
    const links = () => container.querySelectorAll(".stats-category-quick-links a");
    expect(links()).toHaveLength(9);
    fireEvent.click(screen.getByRole("button", {name: "Ver 9 categorías más"}));
    expect(await screen.findByRole("link", {name: /Familia 10/})).toHaveAttribute("href", data.income_categories[9].movements_url);
    expect(links()).toHaveLength(18);
    expect(links()[9].closest("li")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Ver 1 categoría más"}));
    expect(links()[18].closest("li")).toHaveFocus();
    expect(Array.from(links(), link => link.getAttribute("href"))).toEqual(data.income_categories.map(item => item.movements_url));
    expect(screen.queryByRole("button", {name: /más$/})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Gastos"}));
    expect(links()).toHaveLength(1);
    expect(links()[0]).toHaveAttribute("href", data.categories[0].movements_url);
  });

  it("keeps amounts and percentages private in links, tables and advanced analysis", async () => {
    const {container} = render(<StatisticsView privateAmounts />);
    const expectPrivate = () => {
      expect(screen.getAllByRole("dialog")).toHaveLength(1);
      expect(container).not.toHaveTextContent(/\d[\d.,\s]*[€%]/);
      for (const element of container.querySelectorAll("[aria-label], [title]")) {
        expect(element.getAttribute("aria-label") ?? "").not.toMatch(/\d[\d.,\s]*[€%]/);
        expect(element.getAttribute("title") ?? "").not.toMatch(/\d[\d.,\s]*[€%]/);
      }
    };
    fireEvent.click(await screen.findByText("Importes exactos y subcategorías"));
    expect(screen.getByRole("table", {name: /Distribución del periodo/})).toHaveTextContent("••••");
    expectPrivate();
    fireEvent.click(screen.getByRole("button", {name: "Subcategorías"}));
    expect(screen.getByRole("link", {name: "Suministros"}).closest("li")).toHaveTextContent("••••");
    expectPrivate();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    fireEvent.click(screen.getByRole("button", {name: /Tabla mensual completa/}));
    expect(screen.getByRole("table", {name: "Datos de evolución mensual"})).toHaveTextContent("••••");
    expect(container.querySelector('.monthly-series-table [data-label="Resultado"]:is(.positive, .negative)')).toBeNull();
    expectPrivate();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    fireEvent.click(screen.getByText("Análisis avanzado"));
    await screen.findByRole("table", {name: "Gasto neto de cada familia por mes"});
    expect(screen.getAllByRole("link", {name: /••••.*Ver movimientos de Hogar en junio/})).toHaveLength(2);
    expect(container.querySelector(".stats-matrix-legend")).toBeNull();
    expectPrivate();
    fireEvent.click(screen.getByRole("button", {name: "Cambios"}));
    expect(container.querySelector(".stats-variation-amount")).toHaveTextContent("••••");
    expect(container.querySelector(".stats-variation-amount svg")).toBeNull();
    expectPrivate();
    fireEvent.click(screen.getByRole("button", {name: "Patrones"}));
    expect(screen.getByText("Patrones observados")).toBeVisible();
    expectPrivate();
  });

  it("focuses the active period and returns to the opener when the filter sheet closes", async () => {
    render(<StatisticsView />);
    await screen.findByRole("heading", {name: "Resultado del periodo"});

    const trigger = screen.getByRole("button", {name: "Cambiar informe"});
    trigger.focus();
    fireEvent.click(trigger);
    expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
    const sheet = screen.getByRole("dialog", {name: "Cambiar periodo y base"});
    expect(within(sheet).getByRole("button", {name: "12 meses"})).toHaveFocus();

    const close = screen.getByRole("button", {name: "Cerrar"});
    close.focus();
    fireEvent.click(close);
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(sheet).not.toBeInTheDocument();
  });

  it("restores filters from the URL and resets the report", async () => {
    resetScenario("/?tab=statistics&period=6&basis=all&month=2026-06");
    render(<StatisticsView />);
    await screen.findByRole("region", {name: /Detalle mensual de junio de 2026/i});
    expect(screen.queryByRole("table", {name: "Datos de evolución mensual"})).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: /Tabla mensual completa/}));
    expect(screen.getByRole("table", {name: "Datos de evolución mensual"})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    expect(screen.getByRole("heading", {name: "Resultado del periodo"})).toBeInTheDocument();
    expect(screen.getByText("Ingresos menos gastos")).toBeInTheDocument();
    expect(screen.getByText("Todas las categorías")).toBeInTheDocument();
    const comparison = screen.getByRole("region", {name: "Resumen complementario"});
    expect(comparison).toHaveTextContent("Tasa de ahorro");
    expect(comparison).toHaveTextContent("Reembolsos");
    expect(screen.getByText("Análisis avanzado")).toBeInTheDocument();
    expect(screen.queryByRole("dialog", {name: "Análisis avanzado"})).toBeNull();
    expect(screen.queryByText(/Sube|Baja|Mejora|Empeora/)).not.toBeInTheDocument();
    expect(apiMock.statistics).toHaveBeenCalledWith(expect.any(URLSearchParams), {signal: expect.any(AbortSignal)});
    const restoredParams = apiMock.statistics.mock.calls[0][0] as URLSearchParams;
    expect(Object.fromEntries(restoredParams)).toEqual({period: "6", basis: "all"});
    await waitFor(() => expect(apiMock.monthStatistics).toHaveBeenCalledWith("/api/statistics/2026/6/?basis=all&date_from=2025-08-01&date_to=2026-07-13", expect.any(AbortSignal)));
    expect(await screen.findByRole("region", {name: /Detalle mensual de junio de 2026/i})).toBeInTheDocument();
    expect(window.location.search).toContain("month=2026-06");

    resetScenario("/?tab=statistics&period=6&basis=all");
    render(<StatisticsView />);
    await screen.findByRole("heading", {name: "Resultado del periodo"});
    expect(await screen.findByText("2 filtros activos")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Limpiar filtros"}));
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    const resetParams = apiMock.statistics.mock.calls[1][0] as URLSearchParams;
    expect(Object.fromEntries(resetParams)).toEqual({period: "12", basis: "analytics"});
    await waitFor(() => expect(window.location.search).toContain("period=12"));
    expect(window.location.search).toContain("basis=analytics");
  });

  it("opens an editable copy of the active dates and keeps it local when switching basis", async () => {
    render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    expect(screen.getByLabelText("Desde")).toHaveValue(report().scope.date_from);
    expect(screen.getByLabelText("Hasta")).toHaveValue(report().scope.date_to);
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2026-01-01"}});
    await act(async () => {fireEvent.click(screen.getByRole("button", {name: "Todas las categorías"}));});
    expect(apiMock.statistics).toHaveBeenCalledTimes(2);
    expect(Object.fromEntries(apiMock.statistics.mock.calls[1][0])).toEqual({period: "12", basis: "all"});
    expect(screen.getByLabelText("Desde")).toHaveValue("2026-01-01");
    expect(window.location.search).not.toContain("date_from=2026-01-01");
    await act(async () => {fireEvent.click(screen.getByRole("button", {name: "Aplicar rango"}));});
    expect(apiMock.statistics).toHaveBeenCalledTimes(3);
    expect(Object.fromEntries(apiMock.statistics.mock.calls[2][0])).toEqual({
      period: "custom", basis: "all", date_from: "2026-01-01", date_to: "2026-07-13",
    });
  });

  it("can change a rejected first report without retrying its failed parameters", async () => {
    apiMock.statistics.mockRejectedValueOnce(new Error("Periodo no disponible."));
    render(<StatisticsView />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Periodo no disponible.");
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "6 meses"}));
    expect(await screen.findByText("6 meses hasta hoy")).toBeInTheDocument();
    expect(apiMock.statistics).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("returns to the range error on each invalid submission without interrupting date edits", async () => {
    render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    const from = screen.getByLabelText("Desde");
    const to = screen.getByLabelText("Hasta");
    const apply = screen.getByRole("button", {name: "Aplicar rango"});
    fireEvent.change(from, {target: {value: "2026-07-14"}});
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(apply);
      const error = screen.getByText("La fecha de inicio no puede ser posterior a la fecha de fin.");
      await waitFor(() => expect(error.closest("#statistics-range-error")).toHaveFocus());
      expect(from).toHaveAccessibleDescription(error.textContent!);
      expect(to).toHaveAccessibleDescription(error.textContent!);
      expect(apiMock.statistics).toHaveBeenCalledOnce();
    }
    from.focus();
    fireEvent.change(from, {target: {value: ""}});
    expect(from).toHaveFocus();
    fireEvent.change(from, {target: {value: "2026-07-01"}});
    expect(from).toHaveFocus();
    expect(from).not.toHaveAttribute("aria-describedby");
    expect(apiMock.statistics).toHaveBeenCalledOnce();
  });

  it("applies custom range explicitly and preserves focus across pending and error states", async () => {
    render(<StatisticsView />);
    await screen.findByRole("button", {name: "Cambiar informe"});
    expect(await screen.findByTestId("category-donut")).toBeVisible();
    chart.renderLine.mockClear();
    chart.renderDonut.mockClear();
    expect(apiMock.statistics).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2026-01-01"}});
    fireEvent.change(screen.getByLabelText("Hasta"), {target: {value: "2026-07-13"}});
    expect(apiMock.statistics).toHaveBeenCalledTimes(1);
    expect(chart.renderLine).not.toHaveBeenCalled();
    expect(chart.renderDonut).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Aplicar rango"}));
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    const customParams = apiMock.statistics.mock.calls[1][0] as URLSearchParams;
    expect(Object.fromEntries(customParams)).toEqual({period: "custom", basis: "analytics", date_from: "2026-01-01", date_to: "2026-07-13"});
    await waitFor(() => expect(window.location.search).toContain("period=custom"));
    expect(window.location.search).toContain("date_from=2026-01-01");

    resetScenario();
    let finishCustom!: (value: StatisticsPayload) => void;
    apiMock.statistics.mockImplementationOnce(() => Promise.resolve(report())).mockImplementationOnce(() => new Promise((resolve) => {finishCustom = resolve;}));
    render(<StatisticsView />);
    await screen.findByRole("button", {name: "Cambiar informe"});
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2026-01-01"}});
    fireEvent.change(screen.getByLabelText("Hasta"), {target: {value: "2026-07-13"}});
    const apply = screen.getByRole("button", {name: "Aplicar rango"});
    apply.focus();
    fireEvent.click(apply);
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    expect(apply).toHaveAttribute("aria-disabled", "true");
    expect(apply).toHaveAttribute("aria-busy", "true");
    expect(apply).not.toBeDisabled();
    expect(apply).toHaveFocus();
    fireEvent.click(apply);
    expect(apiMock.statistics).toHaveBeenCalledTimes(2);
    await act(async () => {finishCustom(report("custom"));});
    await waitFor(() => expect(apply).toHaveFocus());
    expect(window.location.search).toContain("period=custom");

    apiMock.statistics.mockRejectedValueOnce(new Error("Informe personalizado no disponible."));
    fireEvent.click(apply);
    expect(await screen.findByRole("alert")).toHaveTextContent("Informe personalizado no disponible.");
    expect(screen.getByLabelText("Desde")).toHaveValue("2026-01-01");
    expect(screen.getByLabelText("Hasta")).toHaveValue("2026-07-13");
    expect(screen.getByRole("heading", {name: "Resultado del periodo"})).toBeInTheDocument();
    expect(apply).toHaveFocus();
  });

  it("loads partial-month refunds", async () => {
    const customReport = report("custom");
    customReport.scope = {...customReport.scope, date_from: "2026-06-01", date_to: "2026-06-20", label: "01/06/2026–20/06/2026", is_partial: true};
    customReport.summary = {...customReport.summary, net_expense: 1_120, refunds_applied: 30};
    customReport.monthly_series = [{
      ...customReport.monthly_series[0],
      date_from: "2026-06-01",
      date_to: "2026-06-20",
      net_expense: 1_120,
      refunds_applied: 30,
      is_partial: true,
      is_complete: false,
      detail_url: "/api/statistics/2026/6/?basis=analytics&date_from=2026-06-01&date_to=2026-06-20",
    }];
    const partialMonth: MonthStatisticsPayload = {
      ...monthReport,
      scope: {...monthReport.scope, date_to: "2026-06-20", is_partial: true},
      summary: {...monthReport.summary, net_expense: 1_120, refunds_applied: 30},
      daily_series: [{date: "2026-06-15", ...summary, net_expense: 1_120, refunds_applied: 30}],
    };
    resetScenario("/?tab=statistics&period=custom&basis=analytics&date_from=2026-06-01&date_to=2026-06-20&month=2026-06");
    apiMock.statistics.mockResolvedValueOnce(customReport);
    apiMock.monthStatistics.mockResolvedValueOnce(partialMonth);
    render(<StatisticsView />);

    await screen.findByText("Mes parcial", {selector: ".stats-month-detail-panel p"});
    expect(screen.getByRole("heading", {name: "junio de 2026"})).toBeInTheDocument();
    expect(document.querySelector(".stats-refund-note")).toHaveTextContent("Reembolsos30,00 €");
    expect(document.querySelector(".stats-month-totals")).toHaveTextContent("1120,00 €");
    expect(screen.getByText("Mes parcial", {selector: ".legend-chip.partial"})).toBeInTheDocument();
    const params = apiMock.statistics.mock.calls[0][0] as URLSearchParams;
    expect(Object.fromEntries(params)).toMatchObject({period: "custom", basis: "analytics", date_from: "2026-06-01", date_to: "2026-06-20"});
    await waitFor(() => expect(apiMock.monthStatistics).toHaveBeenCalledWith(customReport.monthly_series[0].detail_url, expect.any(AbortSignal)));
  });

  it("defers monthly detail until month selection", async () => {
    render(<StatisticsView />);
    await screen.findByRole("heading", {name: "Resultado del periodo"});
    expect(apiMock.monthStatistics).not.toHaveBeenCalled();
    const monthSelector = screen.getByLabelText("Mes para profundizar");
    const trendPanel = screen.getByRole("heading", {name: "Flujo neto mensual"}).closest("section");
    expect(trendPanel).toContainElement(monthSelector);
    expect(screen.queryByRole("heading", {name: "Explorar un mes"})).not.toBeInTheDocument();
    expect(trendPanel).toContainElement(screen.getByText("Tabla mensual completa"));
    expect(monthSelector).toHaveValue("");
    expect(document.getElementById("statistics-month-detail")).toBeNull();

    fireEvent.change(monthSelector, {target: {value: "2026-06"}});
    await waitFor(() => expect(apiMock.monthStatistics).toHaveBeenCalledOnce());
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toHaveAttribute("href", monthReport.movements_url);
    expect(screen.queryByText("Mes seleccionado")).not.toBeInTheDocument();
    expect(document.querySelector(".stats-selected-month")).toBeNull();
    const detailPanel = document.getElementById("statistics-month-detail");
    expect(detailPanel?.querySelector("[data-testid=finance-chart]")).toBeNull();
    expect(screen.queryByRole("table", {name: "Datos diarios del mes seleccionado"})).not.toBeInTheDocument();
    expect(screen.queryByText("Últimos movimientos", {exact: false})).not.toBeInTheDocument();
    expect(screen.queryByText("Lecturas del mes", {exact: false})).not.toBeInTheDocument();
    const breakdown = within(screen.getByRole("region", {name: "Categorías del mes"})).getByRole("button", {name: /Importes exactos y subcategorías/});
    fireEvent.click(breakdown);
    const sheet = screen.getByRole("dialog", {name: "Gastos del mes"});
    expect(within(sheet).getByRole("table", {name: "Distribución del mes por familias principales"})).toHaveTextContent("Hogar");
    fireEvent.click(within(sheet).getByRole("button", {name: "Subcategorías"}));
    expect(within(sheet).getByRole("link", {name: "Suministros"})).toHaveAttribute("href", monthReport.categories[0].subcategories[0].movements_url);
    fireEvent.click(within(sheet).getByRole("button", {name: "Cerrar"}));
    expect(breakdown).toHaveFocus();
    expect(monthSelector).toHaveValue("2026-06");
    expect(apiMock.monthStatistics).toHaveBeenCalledOnce();
  });

  it.each(["back", "reset"])("discards an invalid draft on a different report within the same preset (%s)", async (action) => {
    resetScenario("/?tab=statistics&period=12&basis=all");
    render(<StatisticsView />);
    await screen.findByText("12 meses hasta hoy");
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2099-01-03"}});
    fireEvent.click(screen.getByRole("button", {name: "Aplicar rango"}));
    expect(apiMock.statistics).toHaveBeenCalledOnce();
    if (action === "back") {
      act(() => {
        window.history.replaceState({}, "", "/?tab=statistics");
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
    } else {
      fireEvent.click(screen.getByRole("button", {name: "Limpiar filtros"}));
    }
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    expect(screen.queryByLabelText("Desde")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    expect(screen.getByLabelText("Desde")).not.toHaveValue("2099-01-03");
  });

  it("restores a history entry without a report scope even after a filtered entry", async () => {
    resetScenario("/?tab=statistics&period=6&basis=all&month=2026-06");
    render(<StatisticsView />);
    await screen.findByText("6 meses hasta hoy");
    await waitFor(() => expect(apiMock.monthStatistics).toHaveBeenCalledOnce());
    act(() => {
      window.history.replaceState({}, "", "/?tab=statistics");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    expect(Object.fromEntries(apiMock.statistics.mock.calls[1][0])).toEqual({period: "12", basis: "analytics"});
    expect(await screen.findByText("12 meses hasta hoy")).toBeInTheDocument();
    expect(new URL(window.location.href).searchParams.has("month")).toBe(false);
    expect(apiMock.monthStatistics).toHaveBeenCalledOnce();
  });

  it("never rewrites an unrelated route when a delayed report delivers its dates", async () => {
    let finish!: (data: StatisticsPayload) => void;
    apiMock.statistics.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    const {rerender} = render(<StatisticsView isActive />);
    const selected = window.location.href;
    act(() => navigateRoute({tab: "planning", search: new URLSearchParams("plan_month=2026-08")}));
    const target = window.location.href;
    rerender(<StatisticsView isActive={false} routeKey={selected} />);
    await act(async () => finish(report()));
    expect(window.location.href).toBe(target);
    expect(apiMock.statistics).toHaveBeenCalledOnce();
  });

  it("keeps the selected month when the same cached report becomes active again", async () => {
    const url = "/?tab=statistics&period=12&basis=analytics&month=2026-06&date_from=2025-08-01&date_to=2026-07-13";
    resetScenario(url);
    const {statisticsApi} = await vi.importActual<typeof import("../features/statistics/api")>("../features/statistics/api");
    const fetch = vi.fn().mockImplementation(async () => Response.json(report()));
    vi.stubGlobal("fetch", fetch);
    try {
      await statisticsApi.statistics(new URLSearchParams("period=12&basis=analytics"), {prefetch: true});
      apiMock.statistics.mockImplementation(statisticsApi.statistics);
      const {rerender} = render(<StatisticsView isActive />);
      const detail = {name: "Ver movimientos de junio de 2026"};
      expect(await screen.findByRole("link", detail)).toBeVisible();
      window.history.pushState({}, "", "/");
      rerender(<StatisticsView isActive={false} />);
      window.history.pushState({}, "", url);
      await act(async () => { rerender(<StatisticsView isActive />); });
      expect(screen.queryByRole("link", detail)).toBeVisible();
      expect(apiMock.monthStatistics).toHaveBeenCalledOnce();
      expect(fetch).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      await clearOfflineData();
    }
  });

  it("keeps a custom draft when returning to the same report and honors another entry without reloading on local echoes", async () => {
    const {rerender} = render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Personalizado"}));
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2025-01-03"}});
    const url = window.location.href;
    window.history.pushState({}, "", "/");
    rerender(<StatisticsView isActive={false} />);
    window.history.pushState({}, "", url);
    rerender(<StatisticsView isActive />);
    expect(screen.getByLabelText("Desde")).toHaveValue("2025-01-03");
    act(() => navigateRoute({tab: "statistics", search: new URLSearchParams("period=6&basis=all")}));
    expect(await screen.findByText("6 meses hasta hoy")).toBeInTheDocument();
    expect(apiMock.statistics).toHaveBeenCalledTimes(3);
    expect(screen.queryByLabelText("Desde")).toBeNull();
    act(() => {
      window.history.replaceState({}, "", url);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(await screen.findByText("12 meses hasta hoy")).toBeInTheDocument();
    expect(apiMock.statistics).toHaveBeenCalledTimes(4);
  });

  it("aborts both replaced reports in A → B → A and ignores their late responses", async () => {
    let finishA!: (value: StatisticsPayload) => void;
    let finishB!: (value: StatisticsPayload) => void;
    apiMock.statistics
      .mockImplementationOnce(() => new Promise((resolve) => {finishA = resolve;}))
      .mockImplementationOnce(() => new Promise((resolve) => {finishB = resolve;}));
    render(<StatisticsView />);
    act(() => navigateRoute({tab: "statistics", search: new URLSearchParams("period=3")}));
    act(() => navigateRoute({tab: "statistics", search: new URLSearchParams("period=12")}));
    expect(await screen.findByText("12 meses hasta hoy")).toBeInTheDocument();
    const signals = apiMock.statistics.mock.calls.map(([, options]) => options.signal.aborted);
    expect(signals).toEqual([true, true, false]);
    await act(async () => {
      finishB(report("3"));
      finishA({...report(), scope: {...report().scope, label: "Informe caducado"}});
    });
    expect(screen.getByText("12 meses hasta hoy")).toBeInTheDocument();
    expect(window.location.search).toContain("period=12");
  });

  it("cancels monthly detail on deselection and accepts only the new selection of the same month", async () => {
    let finish!: (value: MonthStatisticsPayload) => void;
    apiMock.monthStatistics.mockImplementationOnce(() => new Promise((resolve) => {finish = resolve;}));
    render(<StatisticsView />);
    const selector = await screen.findByLabelText("Mes para profundizar");
    fireEvent.change(selector, {target: {value: "2026-06"}});
    fireEvent.change(selector, {target: {value: ""}});
    fireEvent.change(selector, {target: {value: "2026-06"}});
    const june = {name: "Ver movimientos de junio de 2026"};
    expect(await screen.findByRole("link", june)).toHaveAttribute("href", monthReport.movements_url);
    expect(apiMock.monthStatistics.mock.calls.map(([, signal]) => signal.aborted)).toEqual([true, false]);
    await act(async () => finish({...monthReport, movements_url: "/antiguo"}));
    expect(screen.getByRole("link", june)).toHaveAttribute("href", monthReport.movements_url);
  });

  it("takes the monthly table action to the detail, including a previously selected month", async () => {
    render(<StatisticsView />);
    const table = await screen.findByRole("button", {name: /Tabla mensual completa/});
    for (let visit = 0; visit < 2; visit += 1) {
      fireEvent.click(table);
      fireEvent.click(screen.getByRole("button", {name: /Ver detalle de junio de 2026/i}));
      const detail = await screen.findByRole("region", {name: /Detalle mensual de junio de 2026/i});
      expect(detail).toHaveFocus();
      expect(screen.queryByRole("dialog", {name: "Evolución mensual"})).toBeNull();
      expect(screen.queryByRole("table", {name: "Datos de evolución mensual"})).toBeNull();
    }
    expect(apiMock.monthStatistics).toHaveBeenCalledOnce();
  });

  it("offers a retry when a month with unconfirmed coverage fails to load", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    const overview = report();
    overview.monthly_series[0].activity_status = "unknown";
    apiMock.statistics.mockResolvedValueOnce(overview);
    apiMock.monthStatistics.mockRejectedValueOnce(new Error("No disponible."));
    render(<StatisticsView />);
    fireEvent.click(await screen.findByRole("button", {name: "Reintentar detalle"}));
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toBeVisible();
    expect(apiMock.monthStatistics).toHaveBeenCalledTimes(2);
  });

  it("opens invalid dates restored from history without reloading the previous report", async () => {
    render(<StatisticsView />);
    await screen.findByText("12 meses hasta hoy");
    act(() => {
      window.history.replaceState({}, "", "/?tab=statistics&period=custom&date_from=2026-02-29&date_to=2026-07-13");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByLabelText("Desde")).toHaveAttribute("aria-invalid", "true");
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    expect(screen.getByRole("button", {name: "Cambiar informe"})).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Introduce fechas completas y válidas.");
    expect(apiMock.statistics).toHaveBeenCalledOnce();
  });

  it("rejects an invalid custom link locally, then drops a month absent from the valid result", async () => {
    resetScenario("/?tab=statistics&period=custom&date_from=2026-02-29&date_to=2026-07-13&month=2026-01");
    render(<StatisticsView />);
    expect(await screen.findByRole("button", {name: "Cambiar informe"})).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.getByRole("dialog", {name: "Cambiar periodo y base"})).toBeVisible();
    expect(screen.getByRole("alert")).toHaveTextContent("Introduce fechas completas y válidas.");
    expect(apiMock.statistics).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Desde"), {target: {value: "2026-01-01"}});
    fireEvent.click(screen.getByRole("button", {name: "Aplicar rango"}));
    await waitFor(() => expect(new URLSearchParams(location.search).has("month")).toBe(false));
    expect(apiMock.statistics).toHaveBeenCalledOnce();
    expect(apiMock.monthStatistics).not.toHaveBeenCalled();
    expect(apiMock.monthlyClose).not.toHaveBeenCalled();
    expect(screen.getByLabelText("Mes para profundizar")).toHaveValue("");
  });

  it("does not keep stale month detail while a replacement report is pending or unavailable", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    const previous = report();
    previous.monthly_series.push({...previous.monthly_series[0], month: "2026-05"});
    apiMock.statistics.mockResolvedValueOnce(previous);
    let fail!: (reason: Error) => void;
    apiMock.statistics.mockImplementationOnce(() => new Promise((_, reject) => {fail = reject;}));
    render(<StatisticsView />);
    await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"});
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Todas las categorías"}));
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    fireEvent.change(screen.getByLabelText("Mes para profundizar"), {target: {value: "2026-05"}});
    await act(async () => fail(new Error("Informe no disponible")));
    expect(screen.getByText("No se pudo actualizar el informe.")).toBeVisible();
    expect(apiMock.monthStatistics).toHaveBeenCalledOnce();
    expect(document.getElementById("statistics-month-detail")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(3));
  });

  it("prefetches only the report and pauses chart effects on exit without resetting table controls", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    chart.connect.mockClear();
    chart.disconnect.mockClear();
    const {rerender} = render(<StatisticsView isActive={false} />);
    expect(await screen.findByText("Resultado del periodo", {selector: "h2"})).not.toBeVisible();
    expect(apiMock.statistics).toHaveBeenCalledOnce();
    expect(apiMock.monthStatistics).not.toHaveBeenCalled();
    expect(apiMock.monthlyClose).not.toHaveBeenCalled();
    expect(chart.connect).not.toHaveBeenCalled();

    await act(async () => rerender(<StatisticsView />));
    await waitFor(() => expect(apiMock.monthStatistics).toHaveBeenCalledWith(report().monthly_series[0].detail_url, expect.any(AbortSignal)));
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toBeVisible();
    const table = await screen.findByRole("button", {name: /Tabla mensual completa/});
    fireEvent.click(table);
    const sheet = screen.getByRole("dialog", {name: "Evolución mensual"});
    expect(chart.connect).toHaveBeenCalledOnce();
    rerender(<StatisticsView isActive={false} />);
    expect(sheet).not.toHaveAttribute("open");
    expect(chart.disconnect).toHaveBeenCalledOnce();
    await act(async () => rerender(<StatisticsView />));
    expect(chart.connect).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("button", {name: /Tabla mensual completa/})).toBe(table);
    expect(screen.getByRole("dialog", {name: "Evolución mensual"})).toBe(sheet);
    expect(sheet).toHaveAttribute("open");
  });

  it("does not restore focus a frame after the report filters have closed", async () => {
    const page = (active: boolean) => <><button>Destino</button><StatisticsView isActive={active} /></>;
    const {rerender} = render(page(true));
    fireEvent.click(await screen.findByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    rerender(page(false));
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(destination).toHaveFocus();
  });

  it("clears stale detail on basis change", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    render(<StatisticsView />);
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toBeInTheDocument();
    apiMock.statistics.mockReturnValueOnce(new Promise(() => undefined));
    fireEvent.click(screen.getByRole("button", {name: "Cambiar informe"}));
    fireEvent.click(screen.getByRole("button", {name: "Todas las categorías"}));
    await waitFor(() => expect(apiMock.statistics).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("table", {name: "Datos diarios del mes seleccionado"})).not.toBeInTheDocument();
    expect(document.getElementById("statistics-month-detail")).toBeNull();
  });

  it("distinguishes unknown coverage from zero activity in the overview, detail and legacy cache", async () => {
    const unknownDetail = (): MonthStatisticsPayload => ({
      ...monthReport,
      activity_status: "unknown",
      summary: {income: 0, net_expense: 0, refunds_applied: 0, analytical_result: 0, savings_rate: null},
      daily_series: [{date: "2026-06-01", income: 0, net_expense: 0, refunds_applied: 0, analytical_result: 0, savings_rate: null}],
      categories: [],
    });
    const unknownReport = report();
    unknownReport.monthly_series[0] = {
      ...unknownReport.monthly_series[0],
      activity_status: "unknown",
      income: 0,
      net_expense: 0,
      refunds_applied: 0,
      analytical_result: 0,
      savings_rate: null,
    };
    resetScenario("/?tab=statistics&month=2026-06");
    apiMock.statistics.mockResolvedValueOnce(unknownReport);
    apiMock.monthStatistics.mockResolvedValueOnce(unknownDetail());
    render(<StatisticsView />);
    expect(await screen.findByText("Sin actividad en este mes.", {}, {timeout: 3_000})).toBeInTheDocument();
    expect(screen.queryByRole("table", {name: "Datos diarios del mes seleccionado"})).not.toBeInTheDocument();
    const detailPanel = document.getElementById("statistics-month-detail");
    expect(detailPanel?.querySelector("[data-testid=finance-chart]")).toBeNull();

    resetScenario("/?tab=statistics&month=2026-06");
    apiMock.monthStatistics.mockResolvedValueOnce(unknownDetail());
    render(<StatisticsView />);
    expect(await screen.findByText("Sin actividad en este mes.")).toBeInTheDocument();
    const cachedDetailPanel = document.getElementById("statistics-month-detail");
    expect(cachedDetailPanel).not.toHaveTextContent("Ingresos");

    resetScenario("/?tab=statistics&month=2026-06");
    const cachedOverview = report();
    cachedOverview.monthly_series[0].activity_status = "unknown";
    apiMock.statistics.mockResolvedValueOnce(cachedOverview);
    render(<StatisticsView />);
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toBeInTheDocument();
    expect(screen.queryByText("Sin actividad en este mes.")).not.toBeInTheDocument();

    resetScenario("/?tab=statistics&month=2026-06");
    const legacyMonthData = {...monthReport};
    delete (legacyMonthData as Partial<MonthStatisticsPayload>).activity_status;
    apiMock.monthStatistics.mockResolvedValueOnce(legacyMonthData);
    render(<StatisticsView />);
    expect(await screen.findByText("Sin actividad en este mes.")).toBeInTheDocument();
    const legacyPanel = document.getElementById("statistics-month-detail");
    expect(legacyPanel).not.toHaveTextContent("Ingresos");
  });

  it("keeps unknown coverage out of period totals, the table and matrix", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    const payload = report();
    payload.monthly_series = [
      {...payload.monthly_series[0], month: "2026-05", activity_status: "recorded"},
      {
        ...payload.monthly_series[0],
        activity_status: "unknown",
        income: 0,
        net_expense: 0,
        refunds_applied: 0,
        analytical_result: 0,
        savings_rate: null,
      },
    ];
    payload.comparison.is_comparable = false;
    payload.analysis!.category_matrix.months[1] = {month: "2026-06", is_partial: false, activity_status: "unknown"};
    apiMock.statistics.mockResolvedValueOnce(payload);
    apiMock.monthStatistics.mockResolvedValueOnce({...monthReport, activity_status: "unknown"});
    render(<StatisticsView />);
    expect(await screen.findByText("Sin actividad en este mes.")).toBeInTheDocument();
    expect(screen.getByRole("status", {name: "Cobertura estadística"})).toHaveTextContent("1 mes sin datos");
    const periodSummary = screen.getByRole("region", {name: "Resultado del periodo"});
    const comparison = screen.getByRole("region", {name: "Resumen complementario"});
    expect(within(periodSummary).getByLabelText(/^Resultado del periodo:/)).toBeInTheDocument();
    expect(within(comparison).queryByText(/Ant\./)).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", {name: /Tabla mensual completa/}));
    const table = screen.getByRole("table", {name: "Datos de evolución mensual"});
    const unknownRow = within(table).getByRole("row", {name: /junio de 2026/});
    expect(unknownRow).toHaveTextContent("Cobertura sin verificar");
    expect(unknownRow).not.toHaveTextContent("0,00 €");
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));

    fireEvent.click(screen.getByText("Análisis avanzado"));
    const matrix = await screen.findByRole("table", {name: "Gasto neto de cada familia por mes"});
    expect(within(matrix).getByText("Faltan datos para determinar el gasto de junio de 2026.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cambios"}));
    expect(screen.getByText("Faltan datos de algunos meses para calcular con fiabilidad la variación del gasto.")).toBeInTheDocument();
  });

  it("keeps shell offline deduplication, section order, progressive monthly table, and privacy mode", async () => {
    render(<StatisticsView />);
    await screen.findByRole("heading", {name: "Resultado del periodo"});
    fireEvent(window, new Event("offline"));
    act(() => window.dispatchEvent(new CustomEvent("miscuentas:offline-cache", {detail: {path: "/api/statistics/?period=12", cachedAt: "2026-07-13T11:00:00.000Z"}})));
    await waitFor(() => expect(document.querySelectorAll(".stats-connectivity-status")).toHaveLength(0));

    resetScenario();
    render(<StatisticsView />);
    const trigger = await screen.findByRole("button", {name: "Cambiar informe"});
    const summaryPanel = screen.getByRole("heading", {name: "Resultado del periodo"}).closest("section");
    const categories = screen.getByRole("heading", {name: "Gastos por categoría"}).closest("section");
    const trend = screen.getByRole("heading", {name: "Flujo neto mensual"}).closest("section");
    expect(summaryPanel!.compareDocumentPosition(categories!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(categories!.compareDocumentPosition(trend!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByRole("status", {name: "Estado del informe"})).not.toBeInTheDocument();
    expect(screen.queryByText("Cómo se construye este informe")).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", {name: "Estadísticas"})).not.toBeInTheDocument();
    fireEvent.click(trigger);
    const filters = screen.getByRole("dialog", {name: "Cambiar periodo y base"});
    expect(categories!.compareDocumentPosition(filters) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(filters.compareDocumentPosition(trend!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent(filters, new Event("cancel", {cancelable: true}));
    expect(filters).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();

    const tableButton = screen.getByRole("button", {name: /Tabla mensual completa/});
    expect(document.querySelectorAll(".monthly-series-table tbody tr")).toHaveLength(0);
    expect(tableButton).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("dialog", {name: "Evolución mensual"})).toBeNull();
    expect(screen.queryByRole("table", {name: "Datos de evolución mensual"})).not.toBeInTheDocument();
    fireEvent.click(tableButton);
    const sheet = screen.getByRole("dialog", {name: "Evolución mensual"});
    const table = within(sheet).getByRole("table", {name: "Datos de evolución mensual"});
    expect(table.querySelectorAll("tbody tr")).toHaveLength(report().monthly_series.length);
    expect(table).toBeVisible();
    fireEvent.click(within(sheet).getByRole("button", {name: "Cerrar"}));
    expect(tableButton).toHaveFocus();
    expect(table).not.toBeInTheDocument();

    resetScenario();
    setPrivacyMode(true);
    render(<StatisticsView privateAmounts />);
    const summaryRegion = await screen.findByRole("region", {name: "Resultado del periodo"});
    expect(within(summaryRegion).getAllByLabelText("Importe oculto")).toHaveLength(3);
    expect(within(screen.getByRole("region", {name: "Resumen complementario"})).getAllByLabelText("Importe oculto")).toHaveLength(1);
    expect(summaryRegion).not.toHaveTextContent(/2\.?000,00\s*€/);
    expect(summaryRegion).toHaveTextContent("••••••");
  });

  it("pages changes and observed patterns without mixing categories, links or filters", async () => {
    const data = report();
    const variation = data.comparison.category_variations![0];
    data.comparison.category_variations = Array.from({length: 7}, (_, index) => ({
      ...variation, family_id: index, family_name: `Gasto ${index}`,
      current_movements_url: `/?tab=transactions&category_family=${index}&date_from=2025-08-01`,
      previous_movements_url: `/?tab=transactions&category_family=${index}&date_to=2025-07-31`,
    }));
    data.analysis!.merchants = Array.from({length: 4}, (_, index) => ({
      ...data.analysis!.merchants[0], description: `Tienda ${index}`, movements_url: `/?tab=transactions&description=Tienda+${index}`,
    }));
    apiMock.statistics.mockResolvedValueOnce(data);
    render(<StatisticsView />);
    fireEvent.click(await screen.findByText("Análisis avanzado"));
    const sheet = screen.getByRole("dialog", {name: "Análisis avanzado"});
    fireEvent.click(within(sheet).getByRole("button", {name: "Cambios"}));
    expect(within(sheet).getAllByRole("listitem")).toHaveLength(6);
    fireEvent.click(within(sheet).getByRole("button", {name: "Ver 1 más"}));
    expect(within(sheet).getByRole("link", {name: "Ver movimientos del periodo actual de Gasto 6"})).toHaveAttribute("href", data.comparison.category_variations[6].current_movements_url);
    expect(within(sheet).getByRole("link", {name: "Ver movimientos del periodo anterior de Gasto 6"})).toHaveAttribute("href", data.comparison.category_variations[6].previous_movements_url);
    fireEvent.click(within(sheet).getByRole("button", {name: "Patrones"}));
    const merchants = within(sheet).getByRole("region", {name: "Conceptos que concentran gasto"});
    expect(within(merchants).getAllByRole("listitem")).toHaveLength(3);
    fireEvent.click(within(merchants).getByRole("button", {name: "Ver 1 más"}));
    expect(within(merchants).getByRole("link", {name: "Ver movimientos de Tienda 3"})).toHaveAttribute("href", data.analysis!.merchants[3].movements_url);
    expect(within(sheet).getByRole("region", {name: "Gastos repetidos"})).toHaveTextContent("Mercado");
    expect(apiMock.statistics).toHaveBeenCalledOnce();
  });

  it("renders advanced analysis, empty categorized matrix fallback, and 7/12-month matrix groups", async () => {
    render(<StatisticsView />);
    const advanced = await screen.findByRole("button", {name: /Análisis avanzado/});
    expect(screen.queryByRole("dialog", {name: "Análisis avanzado"})).toBeNull();
    expect(document.querySelector(".stats-advanced-analysis-content")).toBeNull();
    fireEvent.click(advanced);
    const analysis = screen.getByRole("dialog", {name: "Análisis avanzado"});
    expect(within(analysis).getByRole("button", {name: "Evolución"})).toHaveFocus();
    expect(analysis.querySelector(".stats-advanced-analysis-content")?.childElementCount).toBe(1);
    const matrix = screen.getByRole("table", {name: "Gasto neto de cada familia por mes"});
    expect(matrix).toBeInTheDocument();
    expect(within(matrix).getByRole("columnheader", {name: /mayo de 2026.*parcial/i})).toBeInTheDocument();
    expect(within(matrix).getByRole("link", {name: "1100,00 € · Ver movimientos de Hogar en junio de 2026"})).toHaveAttribute("href", "/?tab=transactions&category_family=4");
    expect(within(matrix).queryByRole("link", {name: /mayo de 2026/i})).not.toBeInTheDocument();
    expect(screen.queryByRole("region", {name: "Calidad del análisis"})).not.toBeInTheDocument();
    fireEvent.click(within(analysis).getByRole("button", {name: "Cambios"}));
    expect(matrix).not.toBeInTheDocument();
    expect(await screen.findByRole("heading", {name: "Qué cambió por categoría"})).toBeInTheDocument();
    fireEvent.click(within(analysis).getByRole("button", {name: "Patrones"}));
    expect(screen.getByText("Patrones observados")).toBeInTheDocument();
    expect(screen.getByRole("link", {name: "Revisar suscripciones en Plan"})).toHaveAttribute("href", "/?tab=planning#planning-candidates-heading");
    for (const name of ["Conceptos que concentran gasto", "Gastos repetidos"]) {
      const list = within(analysis).getByRole("region", {name});
      expect(within(list).getByRole("link", {name: "Ver movimientos de Mercado"})).toHaveAttribute("href", "/?tab=transactions&description=Mercado");
    }
    fireEvent(analysis, new Event("cancel", {cancelable: true}));
    expect(advanced).toHaveFocus();

    resetScenario();
    apiMock.statistics.mockResolvedValueOnce({...report(), analysis: {
      ...report().analysis, recurring: [], merchants: [], category_matrix: {months: [], rows: []},
    }});
    render(<StatisticsView />);
    fireEvent.click(await screen.findByText("Análisis avanzado"));
    expect(await screen.findByText("No hay gasto categorizado en este periodo.")).toBeInTheDocument();
    expect(screen.queryByRole("table", {name: "Gasto neto de cada familia por mes"})).not.toBeInTheDocument();
    expect(screen.queryByText("Menor gasto")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Patrones"}));
    expect(screen.getByText("No hay suficiente historial registrado en este periodo.")).toBeVisible();
    expect(screen.getByRole("link", {name: "Revisar suscripciones en Plan"})).toBeVisible();

    for (const monthCount of [7, 12]) {
      resetScenario();
      const payload = report();
      const months = Array.from({length: monthCount}, (_, index) => ({month: `2026-${String(index + 1).padStart(2, "0")}`, is_partial: index === monthCount - 1, activity_status: "recorded" as const}));
      payload.analysis!.category_matrix = {
        months,
        rows: payload.analysis!.category_matrix.rows.map(row => ({...row, values: months.map((month, index) => ({month: month.month, net_expense: (index + 1) * 100, movements_url: `/?tab=transactions&month=${month.month}`}))})),
      };
      apiMock.statistics.mockResolvedValueOnce(payload);
      render(<StatisticsView />);
      fireEvent.click(await screen.findByText("Análisis avanzado"));
      const region = await screen.findByRole("region", {name: "Matriz de gasto por familia y mes"});
      const tables = within(region).getAllByRole("table");
      expect(tables).toHaveLength(2);
      expect(region.querySelectorAll("tbody td")).toHaveLength(monthCount);
      expect(within(region).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual(months.map(month => `/?tab=transactions&month=${month.month}`));
      for (const table of tables) {
        const columns = within(table).getAllByRole("columnheader");
        expect(columns.length).toBeLessThanOrEqual(7);
        for (const cell of table.querySelectorAll<HTMLTableCellElement>("tbody td")) {
          const row = within(cell.closest("tr")!).getByRole("rowheader");
          const column = columns[cell.cellIndex];
          expect(row).toHaveAttribute("scope", "row");
          expect(column).toHaveAttribute("scope", "col");
          const headers = cell.headers.split(/\s+/).map(id => document.getElementById(id));
          expect(headers).toHaveLength(2);
          expect(headers).toContain(row);
          expect(headers).toContain(column);
        }
      }
    }
  });

  it("handles expense spikes, budget navigation, and hidden route safety without daily grid bloat", async () => {
    resetScenario("/?tab=statistics&month=2026-06");
    render(<StatisticsView />);
    expect(await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"})).toBeInTheDocument();
    expect(screen.queryByRole("group", {name: "Calendario de gasto neto diario"})).not.toBeInTheDocument();
    expect(screen.queryByRole("region", {name: "Actividad del intervalo"})).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", {name: /Cierre del mes/})).not.toBeInTheDocument();
    expect(screen.queryByText(/pronóstico|previsión|predecir/i)).not.toBeInTheDocument();

    for (const available_sample_months of [2, 3]) {
      resetScenario("/?tab=statistics&month=2026-06");
      apiMock.monthStatistics.mockResolvedValueOnce({
        ...monthReport,
        insights: {
          ...monthReport.insights,
          spikes: {comparison_months: 12, available_sample_months, minimum_sample_size: 3, items: []},
        },
      });
      render(<StatisticsView />);
      await screen.findByRole("link", {name: "Ver movimientos de junio de 2026"});
      expect(screen.queryByRole("heading", {name: "Picos de gasto"})).not.toBeInTheDocument();
    }

    resetScenario("/?tab=statistics&month=2026-06");
    const navigate = vi.fn();
    render(<StatisticsView navigate={navigate} />);
    fireEvent.click(await screen.findByRole("button", {name: "Preparar presupuesto de Hogar"}));
    expect(navigate).toHaveBeenCalledTimes(1);
    const [tab, transition] = navigate.mock.calls[0];
    expect(tab).toBe("planning");
    expect(Object.fromEntries(transition.search || [])).toEqual({plan_month: "2026-06", budget_category: "4"});

    resetScenario();
    const currentMonth = todayInputValue().slice(0, 7);
    const onPrepareBudget = vi.fn();
    render(<StatisticsInsightsPanel
      insights={monthReport.insights!}
      selectedMonth={currentMonth}
      onPrepareBudget={onPrepareBudget}
    />);
    fireEvent.click(screen.getByRole("button", {name: "Preparar presupuesto de Hogar"}));
    expect(onPrepareBudget).toHaveBeenCalledWith(4, currentMonth);

    resetScenario("/?tab=dashboard");
    render(<StatisticsView isActive />);
    await screen.findByRole("heading", {name: "Resultado del periodo"});
    await waitFor(() => expect(new URL(window.location.href).searchParams.get("tab")).toBe("dashboard"));
  });
});
