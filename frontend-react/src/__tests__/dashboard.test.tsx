import {StrictMode} from "react";
import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {DashboardView} from "../features/dashboard/DashboardView";
import {DashboardCustomizer} from "../features/dashboard/components/DashboardCustomizer";
import {buildDashboardDecisionQueue} from "../features/dashboard/dashboardDecisionQueue";
import {
  canMoveDashboardWidget,
  dashboardData,
  dashboardWidgetOrder,
  isDashboardWidgetVisible,
} from "../features/dashboard/dashboardModel";
import {DASHBOARD_WIDGET_IDS, dashboardWidgetRegistry} from "../features/dashboard/widgets/dashboardWidgetRegistry";
import type {BootstrapPayload} from "../shared/model/bootstrap";
import type {DashboardPreferences} from "../shared/model/dashboard";
import {setPrivacyMode} from "../format";

const apiMocks = vi.hoisted(() => ({
  dashboardOverview: vi.fn(),
  dashboardSnapshot: vi.fn(),
  saveDashboardSnapshot: vi.fn(),
  updateDashboardPreferences: vi.fn(),
  dashboardPreferences: vi.fn(),
}));

vi.mock("../features/dashboard/api", () => ({
  dashboardApi: apiMocks,
}));

const preferences: DashboardPreferences = {
  widget_order: [...DASHBOARD_WIDGET_IDS],
  hidden_widgets: [],
  density: "normal",
  content_mode: "full",
  created_at: "",
  updated_at: "",
  last_snapshot_month: "",
};

let data = {
  metrics: {
    start: "2026-07-01",
    total_balance: 1000,
    income: 500,
    expense: 250,
    net_savings: 250,
    savings_goal: 300,
    safe_to_spend: 200,
  },
  review: {
    has_pending_review: false,
    total_pending_count: 0,
    last_bank_imported_date: "",
  },
  accounts: [{id: 1, name: "Principal", active: true, balance: 1000, color: "#000"}],
  recent: [],
  preferences,
  dashboard: {
    priority_tasks: [],
    bank_errors: [],
    recurring_next: null,
    budget_risk: null,
    category_rise: null,
    refunds: [],
    subscriptions: [],
    account_balances: [{id: 1, name: "Principal", balance: 1000, color: "#000"}],
  },
} as unknown as BootstrapPayload;

const callbacks = {
  onAddTransaction: vi.fn(),
  onOpenAccounts: vi.fn(),
  onCreateObjective: vi.fn(),
  onOpenTransactions: vi.fn(),
  onOpenReview: vi.fn(),
  onOpenImport: vi.fn(),
  onOpenPlanning: vi.fn(),
  onOpenStatistics: vi.fn(),
};

const overview = {
  total_balance: 1000,
  daily_balances: [
    {date: "2026-07-01", balance: 123.45},
    {date: "2026-07-02", balance: -90.08},
    {date: "2026-07-03", balance: 1000},
  ],
  savings_objective_count: 2,
};

function resetScenario() {
  cleanup();
  data = {...data};
  vi.clearAllMocks();
  setPrivacyMode(false);
  apiMocks.dashboardOverview.mockResolvedValue({
    total_balance: 1000, daily_balances: [{date: "2026-07-01", balance: 1000}], savings_objective_count: 0,
  });
  apiMocks.updateDashboardPreferences.mockImplementation(
    async (next: Partial<DashboardPreferences>) => ({
      ok: true,
      preferences: {...preferences, ...next},
    }),
  );
}

function backToSummary() {
  fireEvent.click(screen.getByRole("button", {name: "Volver al resumen"}));
  return screen.findByRole("region", {name: "Estado del mes"});
}

async function openMore() {
  fireEvent.click(screen.getByRole("button", {name: "Avisos y detalles"}));
  return screen.findByRole("region", {name: "Avisos y detalles"});
}

async function openCustomizer() {
  fireEvent.click(screen.getByRole("button", {name: "Personalizar"}));
  return screen.findByRole("dialog", {name: "Personalizar resumen"});
}

describe("dashboard architecture", () => {
  beforeEach(resetScenario);

  it("points at the exact account near a due date and distinguishes silence from missing evidence", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-07-14T13:00:00+02:00"));
    try {
      const current = {
        ...data.accounts[0], bank_link: {
          id: 1, connection_id: 3, display_name: "Principal", remote_balance: 0, remote_balance_currency: "EUR",
          remote_balance_type: "CLBD", balance_updated_at: "2026-07-14T12:05:00+02:00",
          remote_balance_reference_date: "2026-07-13", last_transaction_date: "2026-07-14",
        },
      };
      const previous = {...current, id: 2, bank_link: {...current.bank_link, id: 2, balance_updated_at: "2026-07-14T05:30:00+02:00"}};
      const next = {name: "Seguro", account: "Principal", account_id: 2, date: "2026-07-21", status: "Pendiente", amount: 5123.99, url: "", category: "Casa"};
      const panel = (date: string) => <DashboardView {...callbacks} privateAmounts data={{
        ...data,
        monthly_report: {date_from: "2026-07-01", date_to: "2026-07-14", basis: "all", period: "custom"},
        dashboard: {...data.dashboard, recurring_next: {...next, date}},
        accounts: [current, previous],
        connections: [{
          id: 3, status: "authorized", status_display: "", bank_name: "Banco", bank_country: "ES",
          last_attempt_at: "2026-07-14T12:00:00+02:00", last_synced_at: "2026-07-14T12:10:00+02:00",
          sync_status: "idle", sync_status_display: "", last_error: "", last_synced_at_display: "",
          sync_started_at: "", sync_started_at_display: "", authorized_until: "",
          accounts: [current, previous, {...previous, id: 3, active: false}],
        }],
      }} />;
      const view = render(panel("2026-07-22"));
      expect(screen.queryByText(/Saldo sin confirmar/)).toBeNull();
      // Two seconds behind the bank sync clock still means today's movements arrived.
      clock.mockReturnValue(Date.parse("2026-07-14T12:09:58+02:00"));
      view.rerender(panel("2026-07-21"));
      const link = screen.getByRole("link", {name: "Principal · Saldo sin confirmar · Vencimiento el 21/07/2026"});
      expect(link).toHaveAttribute("href", "/?tab=accounts&account=2");
      expect(link).not.toHaveTextContent(/5123|5\.123/);
      const more = await openMore();
      const notices = within(more).getAllByRole("link", {name: /Saldo sin confirmar/});
      expect(notices).toHaveLength(1);
      expect(notices[0]).toHaveAttribute("href", "/?tab=accounts&account=2");
    } finally {
      clock.mockRestore();
    }
  });

  it("does not steal focus on returning to an already open details panel", async () => {
    const renderTab = (isActive: boolean) => <><button>Other tab</button><DashboardView data={data} {...callbacks} isActive={isActive} /></>;
    const view = render(renderTab(true));
    await openMore();
    view.rerender(renderTab(false));
    const tab = screen.getByRole("button", {name: "Other tab"});
    tab.focus();
    view.rerender(renderTab(true));
    expect(tab).toHaveFocus();
  });

  it("displays the cached balance while the bootstrap is pending and refreshes a mismatch in place", async () => {
    const onRefresh = vi.fn().mockResolvedValue(undefined);
    apiMocks.dashboardOverview.mockResolvedValue({...overview, total_balance: 999});
    const props = {...callbacks, data, onRefresh};
    const view = render(<StrictMode><DashboardView {...props} validatingCache /></StrictMode>);
    expect(screen.getByRole("img", {name: /^Saldo total: 1000,00/})).toBeVisible();
    await act(async () => {});
    expect(apiMocks.dashboardOverview).not.toHaveBeenCalled();
    view.rerender(<StrictMode><DashboardView {...props} /></StrictMode>);
    fireEvent.click(await screen.findByRole("button", {name: "Actualizar resumen"}));
    expect(onRefresh).toHaveBeenCalledOnce();
    expect(apiMocks.dashboardOverview).toHaveBeenCalledOnce();
  });

  it.each([[0, "0 metas de ahorro activas"], [1, "1 meta de ahorro activa"]] as const)("names %i active goals separately from the monthly target", async (count, label) => {
    apiMocks.dashboardOverview.mockResolvedValue({...overview, savings_objective_count: count});
    const view = render(<DashboardView data={data} {...callbacks} />);
    const plan = screen.getByRole("button", {name: /Plan de julio/});
    expect(plan).toHaveTextContent("Metas de ahorro");
    await waitFor(() => expect(plan).toHaveTextContent(label));
    view.rerender(<DashboardView data={data} {...callbacks} privateAmounts />);
    expect(plan).toHaveTextContent("Metas de ahorro");
    expect(plan).not.toHaveTextContent(label);
  });

  it("scrubs the server's closes without recomputing from recent movements or reloading on interaction", async () => {
    apiMocks.dashboardOverview.mockResolvedValue(overview);
    const view = render(<StrictMode><DashboardView data={data} {...callbacks} /></StrictMode>);
    expect(screen.getByText("Cargando evolución…")).toBeInTheDocument();
    const range = await screen.findByRole("slider", {name: "Saldo al cierre de cada día"});
    expect(screen.getByRole("heading", {name: "Resultado de julio"})).toBeInTheDocument();
    expect(screen.getByText(/Arrastra o usa/)).toHaveAttribute("aria-hidden", "true");
    expect(range).toHaveValue("2");
    expect(range).toHaveAttribute("aria-valuetext", expect.stringMatching(/^3 jul, 1000,00/));
    expect(screen.getByRole("button", {name: /Plan de julio/})).toHaveTextContent("2 metas de ahorro activas");
    fireEvent.change(range, {target: {value: "1"}});
    expect(screen.getByRole("heading", {name: "Saldo del 2 jul"})).toBeInTheDocument();
    expect(range).toHaveAttribute("aria-valuetext", expect.stringMatching(/^2 jul, -90,08/));
    expect(screen.getByRole("img", {name: /^Saldo del 2 jul: -90,08/})).toBeInTheDocument();
    fireEvent.blur(range);
    expect(screen.getByRole("img", {name: /^Saldo total: 1000,00/})).toBeInTheDocument();
    await openMore();
    expect(apiMocks.dashboardOverview).toHaveBeenCalledOnce();
    const signal = apiMocks.dashboardOverview.mock.calls[0][0] as AbortSignal;
    view.rerender(<StrictMode><DashboardView data={data} {...callbacks} privateAmounts /></StrictMode>);
    expect(signal.aborted).toBe(true);
    expect(view.container.querySelector(".dashboard-curve")).toBeNull();
    expect(screen.queryByText(/Arrastra o usa/)).toBeNull();
    expect(screen.getByText("Saldo y evolución ocultos")).toBeInTheDocument();
    expect(view.container.innerHTML).not.toMatch(/123,45|90,08|1000,00|500,00|250,00/);
    expect(apiMocks.dashboardOverview).toHaveBeenCalledOnce();
    view.rerender(<StrictMode><DashboardView data={data} {...callbacks} /></StrictMode>);
    expect(screen.queryByRole("slider")).toBeNull();
    await backToSummary();
    expect(await screen.findByRole("slider")).toHaveValue("2");
    expect(apiMocks.dashboardOverview).toHaveBeenCalledTimes(2);
  });

  it("does not claim that a previous month's close will be overwritten", async () => {
    render(<DashboardView {...callbacks} data={{...data, preferences: {...preferences, last_snapshot_month: "2026-06"}}} />);
    const more = await openMore();
    fireEvent.click(await within(more).findByRole("button", {name: "Guardar cierre"}));
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(/se conservan los cierres de otros meses/i);
    expect(dialog).not.toHaveTextContent("Ya existe un cierre para este mes");
    expect(apiMocks.saveDashboardSnapshot).not.toHaveBeenCalled();
  });

  it("adopts a close reported by the server when there was no concurrent save", async () => {
    apiMocks.updateDashboardPreferences.mockResolvedValueOnce({preferences: {...preferences, density: "compact", last_snapshot_month: "2026-07"}});
    render(<DashboardView data={data} {...callbacks} />);
    const dialog = await openCustomizer();
    await act(async () => {fireEvent.click(within(dialog).getByRole("button", {name: "Compacta"}));});
    fireEvent.click(within(dialog).getByRole("button", {name: "Listo"}));
    const more = await openMore();
    await within(more).findByRole("button", {name: "Guardar cierre"});
    expect(within(more).getByText("Guardado · julio de 2026")).toBeVisible();
  });

  it.each(["updateDashboardPreferences", "dashboardPreferences"] as const)("keeps a new close reachable when an older %s response arrives last", async (request) => {
    let finish!: () => void;
    if (request === "dashboardPreferences") apiMocks.updateDashboardPreferences.mockRejectedValueOnce(new Error("Sin conexión."));
    apiMocks[request].mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({preferences: {...preferences, density: "compact"}});
    }));
    apiMocks.saveDashboardSnapshot.mockResolvedValueOnce({snapshot: {
      month: "2026-07", captured_at: "2026-07-26T14:00:00Z", payload: {metrics: data.metrics},
    }});
    render(<DashboardView data={data} {...callbacks} />);
    await openCustomizer();
    fireEvent.click(screen.getByRole("button", {name: "Compacta"}));
    await waitFor(() => expect(apiMocks[request]).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", {name: "Listo"}));
    const more = await openMore();
    fireEvent.click(await within(more).findByRole("button", {name: "Guardar cierre"}));
    await within(more).findByText("Cierre guardado.");
    await act(async () => {finish();});
    expect(within(more).getByRole("button", {name: "Ver cierre"})).toBeVisible();
    expect(within(more).getByText("Guardado · julio de 2026")).toBeVisible();
  });

  it("keeps the previous preview without its success announcement when reloading fails", async () => {
    apiMocks.saveDashboardSnapshot.mockResolvedValueOnce({snapshot: {
      month: "2026-07", captured_at: "2026-07-26T14:00:00Z", payload: {metrics: data.metrics},
    }});
    apiMocks.dashboardSnapshot.mockRejectedValueOnce(new Error("No se pudo cargar el cierre."));
    render(<DashboardView data={data} {...callbacks} />);
    const more = await openMore();
    fireEvent.click(await within(more).findByRole("button", {name: "Guardar cierre"}));
    await within(more).findByText("Cierre guardado.");
    fireEvent.click(within(more).getByRole("button", {name: "Ver cierre"}));
    expect(await within(more).findByRole("alert")).toHaveTextContent("No se pudo cargar el cierre.");
    expect(within(more).queryByText("Cierre guardado.")).toBeNull();
    expect(within(more).getByText(/Capturado el/)).toBeInTheDocument();
  });

  it("reports a missing saved close next to the button that requested it", async () => {
    apiMocks.dashboardSnapshot.mockResolvedValueOnce({snapshot: null});
    render(<DashboardView {...callbacks} data={{...data, preferences: {...preferences, last_snapshot_month: "2026-07"}}} />);
    const more = await openMore();
    const opener = await within(more).findByRole("button", {name: "Ver cierre"});
    fireEvent.click(opener);
    expect(await within(more).findByRole("alert")).toHaveTextContent("No se encontró el cierre guardado.");
    expect(apiMocks.dashboardSnapshot).toHaveBeenCalledWith("2026-07");
    expect(opener).toHaveFocus();
  });

  it("rejects late and mismatched snapshots, retries once requested and distinguishes future bookings from today's close", async () => {
    let finish!: (value: typeof overview) => void;
    apiMocks.dashboardOverview.mockReturnValueOnce(new Promise((resolve) => {finish = resolve;}))
      .mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce({...overview, total_balance: 999})
      .mockResolvedValueOnce({...overview, total_balance: 1010});
    const view = render(<DashboardView data={data} {...callbacks} />);
    await waitFor(() => expect(apiMocks.dashboardOverview).toHaveBeenCalledOnce());
    const updated = {...data, metrics: {...data.metrics}};
    view.rerender(<DashboardView data={updated} {...callbacks} />);
    const retry = await screen.findByRole("button", {name: "Reintentar"});
    await act(async () => {finish(overview);});
    expect(screen.queryByRole("slider")).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByText(/El resumen ha cambiado/)).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Actualizar resumen"})).toBeInTheDocument();
    expect(screen.queryByRole("slider")).toBeNull();
    view.rerender(<DashboardView data={{...data, metrics: {...data.metrics, total_balance: 1010}}} {...callbacks} />);
    const range = await screen.findByRole("slider");
    expect(screen.getByRole("img", {name: /^Saldo total: 1010,00/})).toBeInTheDocument();
    expect(screen.getByText(/movimientos posteriores a hoy/)).toBeInTheDocument();
    fireEvent.focus(range);
    expect(screen.getByRole("img", {name: /^Saldo del 3 jul: 1000,00/})).toBeInTheDocument();
    fireEvent.blur(range);
    expect(screen.getByRole("img", {name: /^Saldo total: 1010,00/})).toBeInTheDocument();
  });

  it("does not fetch or expose a curve with no active accounts or in private mode, and avoids a fictitious chart on day one", async () => {
    const view = render(<DashboardView data={{...data, accounts: []}} {...callbacks} />);
    expect(screen.getByText("Activa una cuenta para ver la evolución.")).toBeInTheDocument();
    view.rerender(<DashboardView data={data} {...callbacks} privateAmounts />);
    await openMore();
    expect(apiMocks.dashboardOverview).not.toHaveBeenCalled();
    view.rerender(<DashboardView data={data} {...callbacks} />);
    const summary = await backToSummary();
    expect(await within(summary).findByText("Mañana podrás comparar los dos primeros días del mes.")).toBeVisible();
    expect(within(summary).queryByText(/Cierre de hoy/)).toBeNull();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(apiMocks.dashboardOverview).toHaveBeenCalledOnce();
  });

  it("reports a distinct first-day close and declines a different calendar month even with an identical total", async () => {
    apiMocks.dashboardOverview.mockResolvedValueOnce({...overview, daily_balances: overview.daily_balances.slice(0, 1)})
      .mockResolvedValueOnce(overview);
    const view = render(<DashboardView data={data} {...callbacks} />);
    expect(await screen.findByText(/Cierre de hoy/)).toHaveTextContent(/123,45/);
    expect(screen.getByText("Mañana podrás comparar los dos primeros días del mes.")).toBeVisible();
    expect(screen.queryByRole("slider")).toBeNull();
    view.rerender(<DashboardView data={{...data, metrics: {...data.metrics, start: "2026-08-01"}}} {...callbacks} />);
    expect(await screen.findByRole("button", {name: "Actualizar resumen"})).toBeInTheDocument();
    expect(screen.queryByRole("slider")).toBeNull();
    expect(view.container).not.toHaveTextContent(/123,45/);
  });

  it("links the first four real ledger rows by date, account, kind and exact concept and uses the booked sign", async () => {
    const recent = Array.from({length: 6}, (_, i) => ({
      id: i + 1, date: "2026-07-03", account: data.accounts[0], kind: i === 0 ? "transfer_out" : "income",
      kind_display: i === 0 ? "Traspaso" : "Ingreso", description: `Café & té ${i + 1}`, signed_amount: i === 0 ? -12.56 : 3.09,
    })) as BootstrapPayload["recent"];
    const source = {...data, recent, metrics: {...data.metrics, net_savings: -19.34}};
    const view = render(<DashboardView data={source} {...callbacks} />);
    const links = screen.getAllByRole("link", {name: /Café/});
    const concept = (link: HTMLElement) => link.querySelector(".dashboard-movement-name")?.textContent;
    expect(links.map(concept)).toEqual(["Café & té 1", "Café & té 2", "Café & té 3", "Café & té 4"]);
    const query = new URL((links[0] as HTMLAnchorElement).href).searchParams;
    expect(Object.fromEntries(query)).toEqual({
      tab: "transactions", exact_description: "Café & té 1", account: "1", date_from: "2026-07-03", date_to: "2026-07-03", kind: "transfer_out",
    });
    expect(links[0]).toHaveTextContent("-12,56");
    expect(links[1]).toHaveTextContent("+3,09");
    expect(screen.getByRole("img", {name: /^Resultado del mes: -19,34/})).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Ver todos"}));
    expect(callbacks.onOpenTransactions).toHaveBeenCalledExactlyOnceWith();
    await openMore();
    expect(screen.getAllByRole("link", {name: /Café/}).map(concept)).toEqual(["Café & té 5", "Café & té 6"]);
    expect(screen.getByRole("heading", {name: "Movimientos anteriores"})).toBeVisible();
    expect(view.container.querySelectorAll(".dashboard-movement")).toHaveLength(6);
    view.rerender(<DashboardView data={source} {...callbacks} privateAmounts />);
    expect(view.container.innerHTML).not.toMatch(/12,56|3,09|19,34/);
    expect(links[1]).not.toHaveTextContent("+");
  });

  it("validates widget registry order, region bounds, legacy IDs, and mode visibility allowlists", () => {
    expect(DASHBOARD_WIDGET_IDS).toEqual([
      "balance", "actions", "priority", "bank_health", "savings", "safe_spend", "budget_risk",
      "recurring_next", "refunds", "subscriptions", "accounts", "category_rise", "recent", "activation",
    ]);
    expect(Object.keys(dashboardWidgetRegistry)).toEqual(DASHBOARD_WIDGET_IDS);
    expect(dashboardWidgetOrder(preferences)).toEqual(DASHBOARD_WIDGET_IDS);
    expect(Object.values(dashboardWidgetRegistry).map(({title}) => title)).toEqual([
      "Saldo",
      "Importar CSV",
      "Revisión pendiente",
      "Salud bancaria",
      "Tasa de ahorro mensual",
      "Margen mensual previsto",
      "Detalle del presupuesto en riesgo",
      "Próximo recurrente",
      "Detalle de reembolsos pendientes",
      "Patrones recurrentes",
      "Saldo por cuenta",
      "Categoría con mayor subida",
      "Últimos movimientos",
      "Primeros pasos",
    ]);
    expect(Object.entries(dashboardWidgetRegistry).every(([id, widget]) => widget.id === id)).toBe(true);

    const order = [...DASHBOARD_WIDGET_IDS];
    expect(canMoveDashboardWidget({order, id: "accounts", direction: 1})).toBe(true);
    expect(canMoveDashboardWidget({order, id: "accounts", direction: -1})).toBe(false);
    expect(canMoveDashboardWidget({order: ["accounts", "recent"], id: "accounts", direction: 1})).toBe(true);
    expect(canMoveDashboardWidget({order: ["recent"], id: "accounts", direction: 1})).toBe(false);

    expect(
      dashboardWidgetOrder({...preferences, widget_order: ["recent", "legacy-widget", "balance"]}),
    ).toEqual([
      "recent",
      "legacy-widget",
      "balance",
      ...DASHBOARD_WIDGET_IDS.filter((id) => id !== "recent" && id !== "balance"),
    ]);

    const criticalDashboard = {
      ...dashboardData(data),
      priority_tasks: [{id: "review", label: "Pendiente", count: 1, severity: "high", url: "/"}],
      bank_errors: [{id: 1}],
    } as ReturnType<typeof dashboardData>;
    const hidden = [...DASHBOARD_WIDGET_IDS];
    const visible = DASHBOARD_WIDGET_IDS.filter((id) =>
      isDashboardWidgetVisible({id, hidden, data, dashboard: criticalDashboard}),
    );

    expect(visible).toEqual(["balance", "priority", "bank_health"]);
  });

  it("keeps personalized blocks separate from the monthly summary and quick actions", async () => {
    const monthly_report = {period: "custom", basis: "all", date_from: "2026-07-01", date_to: "2026-07-15"} as const;
    const customized = {
      ...data, monthly_report,
      preferences: {...preferences, widget_order: ["legacy-widget", "actions", "accounts", "safe_spend"]},
      dashboard: {...data.dashboard, category_rise: {category: "Hogar", current: 80, previous: 60, difference: 20, percent: 33}},
    };
    render(<DashboardView data={customized} {...callbacks} />);
    fireEvent.click(screen.getByRole("button", {name: "Todo revisado"}));
    fireEvent.click(screen.getByRole("button", {name: /Ingresos menos gastos/}));
    const more = await openMore();
    const actions = screen.getByRole("navigation", {name: "Acciones rápidas"});
    fireEvent.click(within(actions).getByRole("button", {name: "Importar CSV"}));
    expect(callbacks.onOpenReview).toHaveBeenCalledOnce();
    expect(callbacks.onOpenImport).toHaveBeenCalledOnce();
    expect(callbacks.onOpenStatistics).toHaveBeenCalledOnce();
    expect(callbacks.onOpenStatistics).toHaveBeenCalledWith(new URLSearchParams(monthly_report));

    expect(within(more).getByRole("heading", {name: "Categoría con mayor subida"})).toBeInTheDocument();
    fireEvent.click(within(more).getByRole("button", {name: "Ver estadísticas del mes"}));
    expect(callbacks.onOpenStatistics).toHaveBeenNthCalledWith(2, new URLSearchParams(monthly_report));
    expect(await within(more).findByRole("heading", {name: "Cierre mensual"})).toBeInTheDocument();

    resetScenario();
    const hidden = {...customized.preferences, hidden_widgets: ["actions", "accounts", "safe_spend", "category_rise"]};
    render(<DashboardView data={{...customized, preferences: hidden}} {...callbacks} />);
    expect(screen.getByRole("region", {name: "Estado del mes"})).toHaveTextContent("Saldo total");
    await openMore();
    expect(screen.queryByRole("navigation", {name: "Acciones rápidas"})).toBeNull();
    expect(screen.queryByText("Margen mensual previsto")).toBeNull();
    expect(screen.queryByRole("heading", {name: "Saldo por cuenta"})).toBeNull();
    expect(screen.queryByRole("heading", {name: "Categoría con mayor subida"})).toBeNull();
    expect(screen.getByText("Aún no hay movimientos.")).toBeInTheDocument();
  });

  it("handles customizer focus trapping, portal mounting, reordering, and guide dismissal", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onClose = vi.fn();
    const {unmount} = render(
      <DashboardCustomizer
        density="normal"
        onDensity={vi.fn()}
        order={[]}
        hidden={[]}
        onClose={onClose}
        onMove={vi.fn()}
        canMove={() => false}
        onToggle={vi.fn()}
        onReset={vi.fn()}
      />,
    );
    const trapDialog = screen.getByRole("dialog", {name: "Personalizar resumen"});
    const close = within(trapDialog).getByRole("button", {name: "Cerrar personalización"});
    const done = within(trapDialog).getByRole("button", {name: "Listo"});

    expect(close).toHaveFocus();
    fireEvent.keyDown(document, {key: "Tab", shiftKey: true});
    expect(done).toHaveFocus();
    fireEvent.keyDown(document, {key: "Tab"});
    expect(close).toHaveFocus();
    fireEvent.keyDown(document, {key: "Escape"});
    expect(onClose).toHaveBeenCalledOnce();

    unmount();
    expect(opener).toHaveFocus();
    opener.remove();

    resetScenario();
    render(<DashboardView data={data} {...callbacks} />);
    expect(screen.getByRole("button", {name: "Todo revisado"})).toBeInTheDocument();
    const simpleEditor = await openCustomizer();
    expect(within(simpleEditor).queryByRole("group", {name: "Vista del resumen"})).toBeNull();
    expect(within(simpleEditor).queryByRole("button", {name: "Saldos"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Listo"}));

    resetScenario();
    const recent = Array.from({length: 5}, (_, id) => ({
      id, date: "2026-07-03", account: data.accounts[0], kind: "income", description: `Abono ${id}`, signed_amount: 1,
    })) as BootstrapPayload["recent"];
    render(<DashboardView data={{...data, recent}} {...callbacks} />);
    const dialog = await openCustomizer();
    const backdrop = dialog.parentElement;
    expect(backdrop).toHaveClass("dashboard-editor-backdrop");
    expect(backdrop?.parentElement).toBe(document.body);
    expect(screen.getAllByText("Fijo", {exact: true})).not.toHaveLength(0);
    expect(screen.getByRole("button", {name: "Cerrar personalización"})).toHaveClass("ui-icon-button");
    expect(screen.getByRole("button", {name: "Restaurar valores iniciales"})).toHaveClass("ui-button--secondary");
    expect(screen.getByRole("button", {name: "Listo"})).toHaveClass("ui-button--primary");

    const order = () => Array.from(dialog.querySelectorAll(".editor-row strong"), (item) => item.textContent);
    const before = order();
    const move = Array.from(dialog.querySelectorAll<HTMLButtonElement>("button[aria-label^='Subir '], button[aria-label^='Bajar ']"))
      .find((button) => !button.disabled);
    expect(move).toBeDefined();
    move!.focus();
    await act(async () => {
      fireEvent.click(move!);
      await new Promise<void>((resolve) => window.requestAnimationFrame(() => resolve()));
    });
    expect(apiMocks.updateDashboardPreferences).toHaveBeenCalledWith({widget_order: expect.any(Array)});
    expect(move!.closest(".editor-row")?.contains(document.activeElement)).toBe(true);
    expect(order()).not.toEqual(before);

    resetScenario();
    const incomplete = {
      ...data,
      activation: {has_active_account: true, has_reviewed_movement: false, pending_review_count: 0, has_savings_objective: false, distinct_activity_months: 0, is_mature: false, time_to_first_reviewed_movement_seconds: null},
    } as BootstrapPayload;
    render(<DashboardView data={incomplete} {...callbacks} />);
    await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Ocultar guía"})); });
    await waitFor(() => expect(apiMocks.updateDashboardPreferences).toHaveBeenCalledWith({hidden_widgets: ["activation"]}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Personalizar"})).toHaveFocus());
    expect(screen.queryByRole("heading", {name: "Primeros pasos"})).not.toBeInTheDocument();
  });

  it("retains queued preference edits during navigation and adopts the next authoritative bootstrap", async () => {
    let finish!: () => void;
    const saved = {...preferences, density: "compact", hidden_widgets: ["actions"]};
    apiMocks.updateDashboardPreferences.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({preferences: {...preferences, density: "compact"}});
    })).mockResolvedValueOnce({preferences: saved});
    const first = render(<DashboardView data={data} {...callbacks} />);
    await openCustomizer();
    fireEvent.click(screen.getByRole("button", {name: "Compacta"}));
    await waitFor(() => expect(apiMocks.updateDashboardPreferences).toHaveBeenCalledOnce());
    first.unmount();
    const returned = render(<DashboardView data={data} {...callbacks} />);
    const shell = returned.container.querySelector(".dashboard-shell");
    expect(shell).toHaveClass("is-compact");
    await openCustomizer();
    fireEvent.click(screen.getByRole("button", {name: "Ocultar Importar CSV"}));
    fireEvent.click(screen.getByRole("button", {name: "Listo"}));
    expect(apiMocks.updateDashboardPreferences).toHaveBeenCalledOnce();
    expect(shell).toHaveClass("is-compact");
    await act(async () => {finish();});
    await waitFor(() => expect(apiMocks.updateDashboardPreferences).toHaveBeenCalledTimes(2));
    expect(apiMocks.updateDashboardPreferences).toHaveBeenNthCalledWith(2, {hidden_widgets: ["actions"]});
    expect(shell).toHaveClass("is-compact");
    returned.rerender(<DashboardView data={{...data, preferences: {...preferences, density: "normal"}}} {...callbacks} />);
    expect(shell).not.toHaveClass("is-compact");
  });

  it("prioritises the decision queue, navigates exceptional signals, avoids duplicates, and preserves hidden operational alerts", async () => {
    const signalData = {
      ...data,
      signals: [{title: "Movimiento inusual", label: "Compra", value: 80, value_kind: "money", detail: {kind: "above_historical_median", baseline: 40}, url: "/?tab=transactions&category=14&kind=expense&analytics=included", severity: 80}],
      review: {...data.review, has_pending_review: false, total_pending_count: 0},
      dashboard: {...data.dashboard, bank_errors: [], budget_risk: null, refunds: [], recurring_next: null},
    } as unknown as BootstrapPayload;
    render(<DashboardView data={signalData} {...callbacks} />);
    await openMore();
    const agenda = screen.getByRole("complementary", {name: "Agenda del resumen"});
    const signalAction = within(agenda).getByRole("link", {name: "Ver movimientos"});
    expect(signalAction).toHaveAccessibleDescription(/Movimiento inusual: Compra/);
    fireEvent.click(within(signalAction).getByText("Movimiento inusual: Compra"));
    expect(callbacks.onOpenTransactions).toHaveBeenCalledExactlyOnceWith("/?tab=transactions&category=14&kind=expense&analytics=included&month=2026-07");

    resetScenario();
    const queued = {
      ...data,
      review_queue: [
        {id: "critical", type: "review", priority: 5, title: "Crítica", detail: "Primera", impact: 0, href: "/?tab=review"},
        {id: "high", type: "review", priority: 20, title: "Alta", detail: "Segunda", impact: 0, href: "/?tab=review"},
        {id: "normal", type: "review", priority: 21, title: "Normal", detail: "Tercera", impact: 0, href: "/?tab=review"},
      ],
    } as BootstrapPayload;
    expect(buildDashboardDecisionQueue(queued).map((item) => item.id)).toEqual(["critical", "high", "normal"]);
    render(<DashboardView data={queued} {...callbacks} />);
    await openMore();
    expect(screen.getByText("Prioridad Crítica")).toBeInTheDocument();
    expect(screen.getByText("Prioridad Alta")).toBeInTheDocument();
    expect(screen.getByText("Prioridad Normal")).toBeInTheDocument();

    resetScenario();
    const withReviewQueue = {
      ...data,
      review: {...data.review, has_pending_review: true, total_pending_count: 2},
    } as BootstrapPayload;
    render(<DashboardView data={withReviewQueue} {...callbacks} />);
    expect(screen.getByRole("button", {name: "2 por revisar"})).toBeVisible();
    await openMore();
    expect(screen.getByRole("link", {name: "Abrir revisión"})).toHaveAttribute("href", "/?tab=review&focus=review-attention");
    expect(screen.queryByRole("button", {name: "Revisar banco"})).not.toBeInTheDocument();

    resetScenario();
    const withBudgetRisk = {
      ...data,
      dashboard: {
        ...data.dashboard,
        budget_risk: {category: {display_name: "Alimentación"}, pace: "high", spent: 120, limit: 100, actual_percent: 120, projected_percent: 140},
      },
    } as unknown as BootstrapPayload;
    const budgetDetail = (payload: BootstrapPayload, hidden = false) =>
      buildDashboardDecisionQueue(payload, hidden).find(item => item.id === "budget-risk")?.detail;
    expect(budgetDetail(withBudgetRisk)).toContain("120 % del presupuesto");
    const projected = {...withBudgetRisk, dashboard: {...withBudgetRisk.dashboard, budget_risk: {
      ...withBudgetRisk.dashboard.budget_risk!, spent: 40, actual_percent: 40, projected_percent: 120,
    }}};
    expect(budgetDetail(projected)).toContain("Previsión de cierre del mes: 120 %");
    expect(budgetDetail(projected, true)).toBe("Gasto por encima del ritmo previsto");
    render(<DashboardView data={withBudgetRisk} {...callbacks} />);
    await openMore();
    expect(screen.getByRole("complementary")).toHaveTextContent(/120\s*% del presupuesto/);
    expect(screen.getByText("Sin sincronizaciones bancarias recientes")).toBeInTheDocument();
    expect(screen.getByText("Alimentación supera el ritmo previsto")).toBeInTheDocument();

    resetScenario();
    const priorityData = {
      ...data,
      signals: [{title: "Movimiento inusual", label: "Compra", value: 80, value_kind: "money", detail: {kind: "above_historical_median", baseline: 40}, url: "/?tab=transactions&category=14&kind=expense&analytics=included", severity: 80}],
      review: {...data.review, has_pending_review: true, total_pending_count: 2},
      dashboard: {
        ...data.dashboard,
        bank_errors: [{id: 1, bank_name: "Banco principal"}],
        budget_risk: {category: {display_name: "Alimentación"}, pace: "high", spent: 120, limit: 100, actual_percent: 120, projected_percent: 140},
        refunds: [{description: "Pedido", amount: 20}],
        recurring_next: {name: "Nómina", date: "2026-07-28", amount: 1000, account: "Principal"},
      },
    } as unknown as BootstrapPayload;
    expect(buildDashboardDecisionQueue(priorityData).map((item) => item.id)).toEqual([
      "bank-errors",
      "pending-review",
      "budget-risk",
      "pending-refunds",
      "signal-Movimiento inusual-Compra",
    ]);
    expect(buildDashboardDecisionQueue(priorityData).some((item) => item.title.includes("Nómina"))).toBe(false);
    render(<DashboardView data={priorityData} {...callbacks} />);
    expect(screen.getByRole("button", {name: "2 por revisar"})).toBeVisible();
    await openMore();
    expect(screen.getAllByText("Conexión bancaria por revisar")).toHaveLength(1);
    expect(screen.getByRole("heading", {name: "Pendientes de atención"})).toBeInTheDocument();
    expect(screen.getByRole("heading", {name: "Recordatorios"})).toBeInTheDocument();
    expect(screen.getByText("Nómina")).toBeInTheDocument();

    resetScenario();
    const hiddenBudgetRisk = {
      ...withBudgetRisk,
      preferences: {...preferences, hidden_widgets: ["budget_risk"]},
    };
    expect(isDashboardWidgetVisible({
      id: "budget_risk",
      hidden: ["budget_risk"],
      data: hiddenBudgetRisk,
      dashboard: dashboardData(hiddenBudgetRisk),
    })).toBe(false);
    expect(buildDashboardDecisionQueue(hiddenBudgetRisk).map((item) => item.id)).toContain("budget-risk");
    render(<DashboardView data={hiddenBudgetRisk} {...callbacks} />);
    await openMore();
    expect(screen.getByText("Alimentación supera el ritmo previsto")).toBeInTheDocument();
    expect(screen.getByRole("link", {name: "Revisar presupuesto"})).toHaveAttribute("href", "/?tab=planning#planning-budgets");
    expect(screen.getByRole("complementary")).not.toHaveTextContent(/(?:120|140)\s*%/);
  });

  it("keeps all distinct signals and overdue tasks alongside the ordered review queue", async () => {
    const signal = {title: "Movimiento inusual", label: "Compra", value: 80, value_kind: "money",
      detail: {kind: "above_historical_median", baseline: 40}, url: "/?tab=transactions&category=14", severity: 80};
    const source = {
      ...data,
      review: {...data.review, has_pending_review: true, total_pending_count: 2, bank_connections_stale: 1},
      review_queue: [{id: "csv:pending", title: "Lote", detail: "Importación", href: "/?tab=review&focus=csv-review", priority: 10}],
      signals: [signal, signal, {...signal, label: "Otra compra", url: "/?tab=transactions&category=15"}],
      dashboard: {...data.dashboard,
        budget_risk: {category: {display_name: "Casa"}, pace: "normal"},
        priority_tasks: [{id: "csv", label: "CSV"}, {id: "recurring", count: 1, label: "Recurrentes vencidos"}]},
    } as unknown as BootstrapPayload;
    expect(buildDashboardDecisionQueue(source).map((item) => item.id)).toEqual([
      "csv:pending", "priority-recurring", "signal-Movimiento inusual-Compra", "signal-Movimiento inusual-Otra compra",
    ]);
    render(<DashboardView data={source} {...callbacks} privateAmounts />);
    const more = await openMore();
    expect(within(more).getByRole("link", {name: "1 conexión necesita sincronización"})).toHaveAttribute("href", "/?tab=accounts#bank-connections");
    expect(within(more).getAllByRole("link", {name: "Ver movimientos"})).toHaveLength(2);
    expect(within(more).getByRole("complementary")).not.toHaveTextContent("40,00");
  });

  it("keeps preference failures visible inside the open editor and restores the saved selection", async () => {
    apiMocks.updateDashboardPreferences.mockRejectedValueOnce(new Error("No se pudieron guardar los cambios."));
    apiMocks.dashboardPreferences.mockResolvedValueOnce({preferences});
    render(<DashboardView data={data} {...callbacks} />);
    const dialog = await openCustomizer();
    fireEvent.click(within(dialog).getByRole("button", {name: "Ocultar Saldo por cuenta"}));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("No se pudieron guardar los cambios.");
    expect(await within(dialog).findByRole("button", {name: "Ocultar Saldo por cuenta"})).toBeVisible();
    expect(screen.getAllByRole("alert")).toHaveLength(1);
  });

  it("returns to the last saved preferences if both a write and its recovery read fail", async () => {
    apiMocks.updateDashboardPreferences.mockResolvedValueOnce({preferences: {...preferences, density: "compact"}})
      .mockRejectedValueOnce(new Error("No se pudo ocultar el saldo."));
    apiMocks.dashboardPreferences.mockRejectedValueOnce(new Error("Sin conexión"));
    const first = render(<DashboardView data={data} {...callbacks} />);
    const dialog = await openCustomizer();
    fireEvent.click(within(dialog).getByRole("button", {name: "Compacta"}));
    fireEvent.click(within(dialog).getByRole("button", {name: "Ocultar Saldo por cuenta"}));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("No se pudo ocultar el saldo.");
    expect(apiMocks.dashboardPreferences).toHaveBeenCalledOnce();
    first.unmount();
    const returned = render(<DashboardView data={data} {...callbacks} />);
    expect(returned.container.querySelector(".dashboard-shell")).toHaveClass("is-compact");
    const reopened = await openCustomizer();
    expect(within(reopened).getByRole("button", {name: "Ocultar Saldo por cuenta"})).toBeVisible();
  });

  it("keeps every dashboard warning visible and labels its destination by the action it opens", async () => {
    const destinations = [
      ["bank:connection", "Conexiones bancarias con incidencia", "Revisar conexiones", "/?tab=accounts#bank-connections"],
      ["bank:pending", "Movimientos bancarios pendientes", "Revisar cola bancaria", "/?tab=review&focus=bank-review"],
      ["csv:pending", "Importaciones CSV pendientes", "Revisar importaciones CSV", "/?tab=review&focus=csv-review"],
      ["duplicates:pending", "Posibles duplicados", "Revisar duplicados", "/?tab=review&focus=bank-duplicate"],
      ["transactions:uncategorized", "Gastos sin categoría", "Ver gastos sin categoría", "/?tab=transactions&kind=expense&category_family=uncategorized"],
      ["recurring:expired", "Reglas recurrentes vencidas", "Ver reglas vencidas", "/?tab=planning#rules-expired"],
    ];
    const review_queue = destinations.map(([id, title, , href], index) => ({id, title, href, type: "notice", priority: index + 1, detail: "Pendiente", impact: 0}));
    render(<DashboardView data={{...data, review_queue}} {...callbacks} />);
    await openMore();
    expect(within(screen.getByRole("complementary")).getAllByRole("listitem")).toHaveLength(6);
    for (const [, title, action, href] of destinations) {
      const link = screen.getByRole("link", {name: action});
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveTextContent(title);
    }
  });

  it("derives activation steps from backend facts and stays hidden when absent, mature, or completed", async () => {
    render(<DashboardView data={data} {...callbacks} />);
    expect(screen.queryByRole("heading", {name: "Primeros pasos"})).not.toBeInTheDocument();

    resetScenario();
    const empty = {
      ...data,
      activation: {
        has_active_account: false,
        has_reviewed_movement: false,
        pending_review_count: 0,
        has_savings_objective: false,
        distinct_activity_months: 0,
        is_mature: false,
        time_to_first_reviewed_movement_seconds: null,
      },
    };
    render(<DashboardView data={empty} {...callbacks} />);
    const heading = screen.getByRole("heading", {name: "Primeros pasos"});
    expect(heading).toBeInTheDocument();
    expect(heading.closest(".dashboard-activation")?.textContent).not.toMatch(/\d+(?:[,.]\d+)?\s*€/);
    expect(screen.getByText("0 de 3 pasos completados")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Añadir o activar una cuenta"}));
    expect(callbacks.onOpenAccounts).toHaveBeenCalledOnce();
    expect(screen.getByText("0 de 3 pasos completados")).toBeInTheDocument();

    resetScenario();
    const partial = {
      ...empty,
      activation: {...empty.activation, has_active_account: true, pending_review_count: 2},
    };
    render(<DashboardView data={partial} {...callbacks} />);
    expect(screen.getByText("2 movimientos pendientes de revisar")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Revisar movimientos"}));
    expect(callbacks.onOpenReview).toHaveBeenCalledOnce();
    expect(callbacks.onAddTransaction).not.toHaveBeenCalled();

    resetScenario();
    const movementNeeded = {
      ...partial,
      activation: {...partial.activation, pending_review_count: 0},
    };
    const {rerender} = render(<DashboardView data={movementNeeded} {...callbacks} />);
    fireEvent.click(screen.getByRole("button", {name: "Añadir mi primer movimiento"}));
    expect(callbacks.onAddTransaction).toHaveBeenCalledOnce();

    const objectiveNeeded = {
      ...movementNeeded,
      activation: {...movementNeeded.activation, has_reviewed_movement: true, distinct_activity_months: 1, time_to_first_reviewed_movement_seconds: 18},
    } as BootstrapPayload;
    rerender(<DashboardView data={objectiveNeeded} {...callbacks} />);
    expect(screen.getByText("Define una meta de ahorro")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Crear una meta de ahorro"}));
    expect(callbacks.onCreateObjective).toHaveBeenCalledOnce();
    expect(screen.getByText("2 de 3 pasos completados")).toBeInTheDocument();

    const mature = {...objectiveNeeded, activation: {...objectiveNeeded.activation!, is_mature: true, distinct_activity_months: 3}};
    rerender(<DashboardView data={mature} {...callbacks} />);
    expect(screen.queryByRole("heading", {name: "Primeros pasos"})).not.toBeInTheDocument();
    const completed = {...objectiveNeeded, activation: {...objectiveNeeded.activation!, has_savings_objective: true}};
    await act(async () => { rerender(<DashboardView data={completed} {...callbacks} />); });
    expect(screen.queryByRole("heading", {name: "Primeros pasos"})).not.toBeInTheDocument();
  });

  it("redacts balances, accounts, and predicted margin in privacy mode and distinguishes imported dates from bank syncs", async () => {
    setPrivacyMode(true);
    try {
      render(<DashboardView data={data} {...callbacks} privateAmounts />);
      expect(screen.getByRole("region", {name: "Estado del mes"})).not.toHaveTextContent(/1[.\s]?000,00/);
      expect(screen.getAllByText("•••• €").length).toBeGreaterThan(0);
      expect(screen.getByRole("region", {name: "Estado del mes"})).toHaveTextContent("•••• €");
      const accounts = (await openMore()).querySelector(".account-balance-list");
      expect(accounts).toHaveTextContent("Principal");
      expect(accounts).toHaveTextContent("•••• €");
      expect(accounts).not.toHaveTextContent(/1[.\s]?000,00/);
    } finally {
      setPrivacyMode(false);
    }

    resetScenario();
    const futureIncome = {...data, metrics: {...data.metrics, total_balance: 0, expected_income: 3000, safe_to_spend: 3000}} as BootstrapPayload;
    const {container, rerender} = render(<DashboardView data={futureIncome} {...callbacks} privateAmounts />);
    expect(container).not.toHaveTextContent(/3\.?000,00/);
    expect(container.querySelector('[aria-label*="3000"], [title*="3000"]')).toBeNull();
    const margin = (await openMore()).querySelector(".dashboard-safe-spend-note");
    expect(margin).toHaveTextContent("•••• €");
    rerender(<DashboardView data={futureIncome} {...callbacks} privateAmounts={false} />);
    expect(margin).toHaveTextContent("3000,00 €");

    resetScenario();
    render(<DashboardView data={{...data, review: {...data.review, last_bank_sync_at: "", last_bank_imported_date: "2026-07-19"}}} {...callbacks} />);
    await openMore();
    expect(screen.getByText("Sin sincronizaciones bancarias recientes")).toBeInTheDocument();
    expect(screen.getByText("Último movimiento importado: 19/07/2026")).toBeInTheDocument();
    expect(screen.queryByText(/Última sincronización: 19\/07\/2026/)).not.toBeInTheDocument();
  });

  it("distinguishes recorded balance, monthly result, negative/missing margin, and Planning-only subscription notices", async () => {
    const futureIncome = {
      ...data,
      metrics: {...data.metrics, total_balance: 0, income: 0, expense: 0, net_savings: 0, expected_income: 3000, commitments: 0, savings_goal: 0, safe_to_spend: 3000},
      accounts: [{id: 1, name: "Principal", active: true, balance: 0, color: "#000"}],
      dashboard: {...data.dashboard, account_balances: [{id: 1, name: "Principal", balance: 0, color: "#000"}]},
    } as unknown as BootstrapPayload;
    render(<DashboardView data={futureIncome} {...callbacks} />);

    const month = screen.getByRole("region", {name: "Estado del mes"});
    expect(month).toHaveTextContent("Saldo total");
    expect(within(month).getByRole("img", {name: /^Saldo total: 0,00\s*€$/})).toBeVisible();
    expect(month).toHaveTextContent("Ingresos menos gastos");
    expect(month).not.toHaveTextContent(/3\.?000,00/);
    const morePanel = await openMore();
    let margin = morePanel.querySelector(".dashboard-safe-spend-note") as HTMLElement;
    expect(margin).toHaveTextContent("Margen mensual previsto");
    expect(margin).toHaveTextContent(/3\.?000,00/);
    expect(margin).not.toHaveTextContent("Incluye ingresos recurrentes pendientes");
    expect(month).not.toHaveTextContent("Gasto seguro");
    expect(month).not.toHaveTextContent("Disponible hasta final de mes");
    expect(within(morePanel).getByRole("link", {name: "Ver desglose en Plan"})).toHaveAttribute("href", "/?tab=planning&plan_month=2026-07#planning-margin-title");
    await backToSummary();
    fireEvent.click(screen.getByRole("button", {name: /Plan de julio/}));
    expect(callbacks.onOpenPlanning).toHaveBeenCalledOnce();

    resetScenario();
    const negative = {...data, metrics: {...data.metrics, safe_to_spend: -250}} as unknown as BootstrapPayload;
    const view = render(<DashboardView data={negative} {...callbacks} />);
    const negMonth = await openMore();
    margin = negMonth.querySelector(".dashboard-safe-spend-note") as HTMLElement;
    expect(margin.querySelector("strong")).toHaveClass("negative");
    expect(margin).toHaveTextContent(/-250,00/);

    view.rerender(<DashboardView data={{...data, metrics: {...data.metrics, safe_to_spend: undefined}} as BootstrapPayload} {...callbacks} />);
    margin = negMonth.querySelector(".dashboard-safe-spend-note") as HTMLElement;
    expect(margin.querySelector("strong")).toHaveTextContent(/^Sin datos$/);

    resetScenario();
    const withPlanningOnlyDetails = {
      ...data,
      metrics: {
        ...data.metrics,
        savings_rate: 25,
        projection: {
          normalized_savings: 999,
          expense_delta_vs_pace: 120,
        },
      },
      dashboard: {
        ...data.dashboard,
        subscriptions: [{
          description: "Servicio que no debe listarse",
          median_amount: 49,
          months_seen: 5,
          typical_day: 2,
        }],
      },
    } as unknown as BootstrapPayload;
    const {rerender} = render(<DashboardView data={withPlanningOnlyDetails} {...callbacks} />);
    await openMore();
    expect(screen.getByText("Tasa de ahorro mensual")).toBeInTheDocument();
    expect(screen.getByText("25,0%")).toBeInTheDocument();
    expect(screen.queryByText("Servicio que no debe listarse")).not.toBeInTheDocument();
    expect(screen.getByText("200,00 €")).toBeInTheDocument();
    expect(screen.getByText(/1 patrón pendiente de confirmar/)).toBeInTheDocument();
    const subscriptionLink = {name: "Revisar suscripciones en Plan"};
    expect(screen.getByRole("link", subscriptionLink)).toHaveAttribute("href", "/?tab=planning#planning-candidates-heading");
    for (const count of [4, 0]) {
      const updated = {...withPlanningOnlyDetails, dashboard: {...withPlanningOnlyDetails.dashboard!, pending_subscription_count: count}};
      rerender(<DashboardView data={updated} {...callbacks} />);
      if (count) expect(screen.getByText("4 patrones pendientes de confirmar")).toBeInTheDocument();
      else expect(screen.queryByRole("link", subscriptionLink)).not.toBeInTheDocument();
    }
    await backToSummary();
    fireEvent.click(screen.getByRole("button", {name: /Plan de julio/}));
    expect(callbacks.onOpenPlanning).toHaveBeenCalledOnce();
  });

  it("keeps a budget alert separate from transaction review and returns to the chosen entry point", async () => {
    const source = {...data, review_queue: [
      {id: "budget", type: "review", priority: 10, title: "Comida", detail: "Ritmo alto", impact: 0, href: "/?tab=planning"},
    ]} as BootstrapPayload;
    render(<DashboardView data={source} {...callbacks} />);
    const bell = screen.getByRole("button", {name: "1 aviso pendiente"});
    expect(bell).toHaveTextContent("1");
    fireEvent.click(screen.getByRole("button", {name: "Sin movimientos por revisar"}));
    expect(callbacks.onOpenReview).toHaveBeenCalledOnce();
    fireEvent.click(bell);
    expect(await screen.findByRole("heading", {name: "1 aviso pendiente"})).toBeVisible();
    const back = screen.getByRole("button", {name: "Volver al resumen"});
    expect(back).toHaveFocus();
    expect(back).toHaveAccessibleDescription("1 aviso pendiente");
    await backToSummary();
    expect(screen.getByRole("button", {name: "1 aviso pendiente"})).toHaveFocus();
    await openMore();
    expect(screen.getByRole("heading", {name: "Pendientes de atención"})).toBeVisible();
    expect(screen.getByRole("button", {name: "Volver al resumen"})).not.toHaveAttribute("aria-description");
  });

  it("does not imply an exact alert count for bank notices or a clear queue for an inconsistent response", async () => {
    const review = {...data.review, bank_connections_stale: 1};
    const view = render(<DashboardView data={{...data, review}} {...callbacks} />);
    expect(screen.getByRole("button", {name: "Conexiones sin actualizar"})).toHaveTextContent("!");
    expect(screen.getByRole("button", {name: "Sin movimientos por revisar"})).toBeVisible();
    view.rerender(<DashboardView data={{...data, review: {...review, csv_pending_count: 1}}} {...callbacks} />);
    expect(screen.getByRole("button", {name: "Abrir revisión"})).toBeVisible();
    view.rerender(<DashboardView data={{...data, review: {...review, has_pending_review: true}}} {...callbacks} />);
    expect(screen.getByRole("button", {name: "Abrir revisión"})).toBeVisible();
    expect(screen.queryByText("Sin movimientos por revisar")).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Pendientes de atención"})).toHaveTextContent("!");
    await openMore();
    expect(screen.getByRole("link", {name: "1 conexión necesita sincronización"})).toBeVisible();
  });

  it("highlights the review action only when pending operations exist", async () => {
    const withPending = {
      ...data,
      review: {...data.review, has_pending_review: true, total_pending_count: 3, bank_pending_count: 3},
    } as unknown as BootstrapPayload;
    const {rerender} = render(<DashboardView data={withPending} {...callbacks} />);
    const pendingButton = screen.getByRole("button", {name: /3 por revisar/});
    expect(pendingButton).toHaveClass("dashboard-review--pending");
    await act(async () => { rerender(<DashboardView data={data} {...callbacks} />); });
    expect(screen.getByRole("button", {name: "Todo revisado"})).not.toHaveClass("dashboard-review--pending");
  });
});
