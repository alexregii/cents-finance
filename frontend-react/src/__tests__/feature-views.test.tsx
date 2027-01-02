import {deferred, expectPendingButton} from "../test-fixtures/async";
import {createAccountAndCategory} from "../test-fixtures/catalog";
import {act, cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {AccountsView} from "../features/accounts/AccountsView";
import {AccountDetailView} from "../features/accounts/AccountDetailView";
import {PlanningView} from "../features/planning/PlanningView";
import {PlanningSections} from "../features/planning/PlanningSections";
import {PlanningResults} from "../features/planning/PlanningResults";
import {setPrivacyMode} from "../format";
import {ApiError} from "../shared/api/client";
import type {Account} from "../shared/model/accounts";
import type {AccountDetail} from "../features/accounts/types";
import type {LiquidityForecast, PlanningCalendarPayload, PlanningPayload, RecurringRule} from "../shared/model/planning";
import type {Transaction} from "../shared/model/transactions";
import {consumeCategoryRuleDraftHandoff} from "../shared/lib/categoryRuleDraftHandoff";

const apiMock = vi.hoisted(() => ({
  bankConnectOptions: vi.fn(),
  bankSetup: vi.fn(),
  prepareBank: vi.fn(),
  activateBank: vi.fn(),
  accountDetail: vi.fn(),
  createAccount: vi.fn(),
  createBudget: vi.fn(),
  deleteAccount: vi.fn(),
  deleteBudget: vi.fn(),
  updateSavingsGoal: vi.fn(),
  reconnectBank: vi.fn(),
  occurrenceAction: vi.fn(),
  planning: vi.fn(),
  saveReconciliation: vi.fn(),
  prepare: vi.fn(),
  updateBudget: vi.fn(),
  createRecurringRule: vi.fn(),
  reviewSubscription: vi.fn(),
  createCategoryRuleFromCandidate: vi.fn(),
  calendar: vi.fn(),
  liquidity: vi.fn(),
  updateRecurringRule: vi.fn(),
  setRecurringRuleActive: vi.fn(),
}));

vi.mock("../features/accounts/api", () => ({accountsApi: apiMock}));
vi.mock("../features/planning/api", () => ({planningApi: apiMock}));
vi.mock("../shared/api/banking", () => ({bankingApi: apiMock}));

const {account, category} = createAccountAndCategory();

const recentTransaction: Transaction = {
  id: 44,
  kind: "expense",
  kind_display: "Gasto",
  amount: 12.5,
  signed_amount: -12.5,
  date: "2026-07-15",
  description: "Compra reciente",
  notes: "",
  account,
  category,
  source: "manual",
  source_display: "Manual",
  refund_for_id: null,
  is_refund: false,
  is_transfer: false,
  tags: [],
  attachments: [],
};

const planningPayload: PlanningPayload = {
  period: {month: "2026-07", start: "2026-07-01", end: "2026-07-31", as_of: "2026-07-16", status: "current", partial: true},
  goal: {configured: false, active: false, percentage: 0, minimum: 0, target: 0},
  savings_objectives: {
    items: [],
    summary: {ledger_balance: 0, eligible_balance: 0, assigned_total: 0, free_to_assign: 0, overallocated: false, overallocated_by: 0, confirmation_token: "empty"},
  },
  margin: {expected_income: 0, confirmed_expense: 0, pending_recurring: 0, savings_goal: 0, available: 0},
  metrics: {start: "2026-07-01", end: "2026-07-31", income: 0, expense: 0, net_savings: 0},
  projection: null,
  subscription_candidates: [],
  budget_progress: [],
  budgets: [],
  rules: [],
  occurrences: [],
  accounts: [account],
  categories: [category],
};

const createdRecurringRule: RecurringRule = {
  id: 12,
  name: "Servicio de vídeo",
  kind: "expense",
  amount: 12,
  account,
  category,
  frequency: "monthly",
  frequency_display: "Mensual",
  day_of_month: 3,
  start_date: "2026-07-03",
  end_date: "",
  notes: "Detectado como patrón",
  active: true,
  lifecycle: "active",
  affects_selected_month: true,
};

const planningWithRecurringRule = (planning: PlanningPayload): PlanningPayload => ({
  ...planning,
  rules: [createdRecurringRule],
  subscription_candidates: [],
});

const planningWithBudget = (planning: PlanningPayload, id: number, limit: number): PlanningPayload => {
  const budget = {id, month: "2026-07", category, limit};
  return {
    ...planning,
    budgets: [budget],
    budget_progress: [{id, category, limit, spent: 0, remaining: limit, percent: 0, actual_percent: 0, projected_percent: 0, pace: "normal"}],
  };
};

const videoCandidate: PlanningPayload["subscription_candidates"][number] = {
  key: "video-1",
  normalized_description: "servicio de vídeo",
  evidence_signature: "a".repeat(64),
  description: "Servicio de vídeo",
  median_amount: 12,
  annual_cost: 144,
  confirmed_annual_cost: null,
  monthly_periodicity_confirmed: false,
  months_seen: 4,
  typical_day: 3,
  last_date: "2026-07-03",
  latest_amount: 12,
  latest_month_median: 12,
  previous_median: 12,
  exceptional_charge: false,
  confirmed_step_change: false,
  has_category_rule: false,
  has_recurring_rule: false,
  review_status: "pending",
  review_reason: "new",
  reviewed_status: null,
  review_revision: 0,
  next_review_date: null,
  reviewed_at: null,
  account: {id: account.id, name: account.name},
  category: {id: category.id, name: category.name, display_name: category.display_name},
  movements_url: "/?tab=transactions&category_family=2",
  category_rule_input: {
    description: "Servicio de vídeo",
    kind: "expense",
    category: category.id,
    priority: 100,
    match_mode: "contains",
    account: account.id,
    amount_min: null,
    amount_max: null,
    active: true,
  },
  recurring_rule_input: {
    name: "Servicio de vídeo",
    kind: "expense",
    amount: 12,
    account: account.id,
    category: category.id,
    frequency: "monthly",
    day_of_month: 3,
    start_date: "2026-07-03",
    end_date: "",
    notes: "Detectado como patrón",
    active: true,
  },
};

const calendarPayload: PlanningCalendarPayload = {
  month: "2026-07", currency: "EUR", period: planningPayload.period, confirmed_count: 1, forecast_count: 1, warning: "",
  days: [{date: "2026-07-01", in_month: true, confirmed: [{id: "1", date: "2026-07-01", description: "Nómina", amount: 1200, kind: "income", state: "confirmed", account: "Cuenta diaria", is_transfer: false}], forecast: [{id: "2", date: "2026-07-01", description: "Alquiler", amount: -700, kind: "expense", state: "forecast", account: "Cuenta diaria", is_transfer: false}], income: 1200, expense: -700, transfer_net: 0, actual_income: 1200, actual_expense: 0, actual_transfer_net: 0, projected_income: 0, projected_expense: -700, projected_transfer_net: 0, actual_count: 1, projected_count: 1, has_income: true, has_expense: true, has_transfer: false, ending_balance: 1750}],
};

const liquidityForecastPayload: LiquidityForecast = {
  date_from: "2026-07-16",
  date_to: "2026-07-16",
  currency: "EUR",
  status: "known",
  accounts: [{
    account_id: account.id,
    name: account.name,
    status: "known",
    starting_balance: 100,
    provenance: {kind: "ledger", cut_date: "2026-07-15"},
    unknown_reasons: [],
    starting_adjustments: [],
    minimum_balance: 100,
    minimum_date: "2026-07-16",
    first_deficit_date: null,
    daily_series: [{
      date: "2026-07-16",
      opening_balance: 100,
      closing_balance: 100,
      confirmed_net_cashflow: 0,
      forecast_net_cashflow: 0,
      confirmed_income: 0,
      confirmed_expense: 0,
      confirmed_transfer_net: 0,
      forecast_income: 0,
      forecast_expense: 0,
      forecast_transfer_net: 0,
      cashflows: [],
    }],
  }],
  starting_balance: 100,
  daily_series: [],
  minimum_balance: 100,
  minimum_date: "2026-07-16",
  first_deficit_date: null,
  assumptions: [],
};

const accountDetail: AccountDetail = {
  account,
  period: {start: "2026-07-01", end: "2026-07-16", income: 1200, expense: 430},
  recent: [],
  connection: null,
  latest_reconciliation: null,
};

async function choosePlanningComposer(kind: "Presupuesto" | "Recurrente") {
  const view = render(<PlanningView openComposerToken={0} />);
  await screen.findByRole("heading", {name: "Margen mensual previsto"});
  view.rerender(<PlanningView openComposerToken={1} />);
  fireEvent.click(await screen.findByRole("button", {name: kind}));
}

async function reviewSuggestion(description = "Servicio de vídeo") {
  fireEvent.click(await screen.findByRole("button", {name: "Revisar " + description}));
  return within(screen.getByRole("dialog", {name: description}));
}

function resetPlanningScenario() {
  setPrivacyMode(false);
  vi.clearAllMocks();
  apiMock.prepare.mockReset().mockResolvedValue({ok: true, month: "2026-07", created: 0});
  apiMock.planning.mockReset().mockResolvedValue(planningPayload);
  apiMock.calendar.mockReset().mockResolvedValue(null);
  apiMock.liquidity.mockReset().mockResolvedValue(liquidityForecastPayload);
  apiMock.createBudget.mockReset().mockResolvedValue({ok: true, budget: {id: 9, month: "2026-07", category, limit: 300}});
  apiMock.updateBudget.mockReset();
  apiMock.deleteBudget.mockReset();
  apiMock.occurrenceAction.mockReset();
  apiMock.createCategoryRuleFromCandidate.mockReset().mockResolvedValue({ok: true});
  apiMock.createRecurringRule.mockReset().mockResolvedValue({ok: true});
  apiMock.setRecurringRuleActive.mockReset();
  apiMock.updateSavingsGoal.mockReset().mockResolvedValue({ok: true, goal: {id: null, percentage: 25, minimum: 0, active: true, updated_at: "2026-07-16T00:00:00Z"}});
  apiMock.reviewSubscription.mockReset().mockResolvedValue({ok: true, idempotent: false});
  sessionStorage.removeItem("mis-cuentas:category-rule-draft");
  window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-07");
}

function resetAccountsScenario(url = "/?tab=accounts") {
  cleanup();
  setPrivacyMode(false);
  vi.clearAllMocks();
  apiMock.bankConnectOptions.mockReset().mockResolvedValue({
    ok: true,
    configured: true,
    country: "ES",
    banks: [{name: "Banco de pruebas", country: "ES"}],
  });
  apiMock.createAccount.mockReset().mockResolvedValue({ok: true, account});
  apiMock.deleteAccount.mockReset();
  window.history.replaceState({}, "", url);
}

function resetAccountDetailScenario() {
  cleanup();
  setPrivacyMode(false);
  vi.clearAllMocks();
  apiMock.accountDetail.mockReset().mockResolvedValue(accountDetail);
  apiMock.saveReconciliation.mockReset().mockResolvedValue({ok: true, snapshot: {
    id: 3,
    date: "2026-07-16",
    statement_balance: 1000,
    ledger_balance: 990,
    difference: 10,
    status: "difference",
    status_display: "Con diferencia",
    created_at: "2026-07-16T10:00:00+02:00",
  }});
}

it("keeps the savings link when every goal is archived and counts achieved goals still in use", () => {
  const goal = {
    id: 1, name: "Viaje", target_amount: 660, assigned_amount: 660, remaining_amount: 0,
    target_date: "2027-07-26", priority: 1, achieved: true, archived: true,
    revision: 1, recurring_rule_id: null, annual_reserve: null,
  } as const;
  const sections = (items: PlanningPayload["savings_objectives"]["items"]) =>
    <PlanningSections onOpen={vi.fn()} planning={{...planningPayload,
      savings_objectives: {...planningPayload.savings_objectives, items},
    }} />;
  const view = render(sections([goal]));
  expect(screen.getByRole("link", {name: "Ahorro y metas"})).toHaveAttribute("href", "#planning-savings");
  view.rerender(sections([goal, {...goal, id: 2, archived: false}]));
  expect(screen.getByRole("link", {name: /^Ahorro y metas\s*1$/})).toHaveAttribute("href", "#planning-savings");
});

it("counts the pending subscription reviews, including a due review, and keeps saved decisions reachable", () => {
  const sections = (subscription_candidates: PlanningPayload["subscription_candidates"]) =>
    <PlanningSections onOpen={vi.fn()} planning={{...planningPayload, subscription_candidates,
      calendar_subscriptions: [{transaction_ids: ["1"], rule_ids: [], annual_cost: 144, changed_id: null, previous_median: 12}],
    }} />;
  const saved = {...videoCandidate, review_status: "accepted", reviewed_status: "accepted", review_reason: ""} as const;
  const view = render(sections([saved]));
  expect(screen.getByRole("link", {name: "Suscripciones"})).toHaveAttribute("href", "#planning-candidates-heading");
  view.rerender(sections([
    {...saved, review_status: "pending", review_reason: "review_due"},
    {...videoCandidate, key: "music"},
    {...videoCandidate, key: "ignored", review_status: "dismissed", review_reason: ""},
  ]));
  expect(screen.getByRole("link", {name: /^Suscripciones por revisar\s*2$/})).toHaveAttribute("href", "#planning-candidates-heading");
});

describe("PlanningView", () => {
  const routeKey = "http://localhost/?tab=planning&plan_month=2026-07&budget_category=2";
  const withCandidate = {...planningPayload, subscription_candidates: [videoCandidate]};
  const refreshedPlan = planningWithRecurringRule(withCandidate);

  beforeEach(resetPlanningScenario);

  it("opens composers from empty planning states and restores focus", async () => {
    apiMock.planning.mockResolvedValueOnce(planningPayload).mockResolvedValueOnce(planningWithBudget(planningPayload, 9, 300));
    await choosePlanningComposer("Presupuesto");

    expect(screen.getByText("Aún no hay presupuestos este mes.")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Añadir un ingreso o pago recurrente"})).toBeEnabled();
    expect(screen.getByRole("button", {name: "Cerrar presupuesto"})).toBeInTheDocument();

    fireEvent.change(await screen.findByLabelText("Límite"), {target: {value: "300"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "2"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar presupuesto"}));

    await waitFor(() => expect(apiMock.createBudget).toHaveBeenCalledWith(expect.objectContaining({month: "2026-07", category: "2", limit: "300"})));
    expect(await screen.findByRole("status")).toHaveTextContent("Presupuesto guardado.");
    const budget = document.getElementById("planning-budget-9");
    expect(budget).toHaveTextContent("Comida");
    await waitFor(() => expect(budget).toHaveFocus());
    expect(apiMock.planning.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-07"]);
  });

  it("opens the composer from the external action token", async () => {
    const {rerender} = render(<PlanningView openComposerToken={0} />);
    await screen.findByRole("heading", {name: "Margen mensual previsto"});
    rerender(<PlanningView openComposerToken={1} />);
    const choice = await screen.findByRole("button", {name: "Presupuesto"});
    await waitFor(() => expect(choice).toHaveFocus());
    fireEvent.click(choice);
    await waitFor(() => expect(screen.getByLabelText("Mes", {selector: 'input[type="month"]'})).toHaveFocus());
  });

  it("guards against double submission when creating a budget", async () => {
    let finish: (() => void) | undefined;
    apiMock.planning.mockResolvedValueOnce(planningPayload).mockResolvedValueOnce(planningWithBudget(planningPayload, 11, 300));
    apiMock.createBudget.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ok: true, budget: {id: 11, month: "2026-07", category, limit: 300}});
    }));
    await choosePlanningComposer("Presupuesto");
    fireEvent.change(await screen.findByLabelText("Límite"), {target: {value: "300"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "2"}});
    const save = screen.getByRole("button", {name: "Guardar presupuesto"});
    save.focus();
    fireEvent.click(save);
    fireEvent.click(save);
    expect(apiMock.createBudget).toHaveBeenCalledOnce();
    const saving = screen.getByRole("button", {name: "Guardando…"});
    expectPendingButton(saving);
    fireEvent.click(saving);
    expect(apiMock.createBudget).toHaveBeenCalledOnce();
    expect(screen.getByLabelText("Límite")).toHaveValue("300");
    expect(screen.getByLabelText("Límite")).toBeDisabled();
    finish?.();
    expect(await screen.findByRole("status")).toHaveTextContent("Presupuesto guardado.");
    expect(document.getElementById("planning-budget-11")).toHaveTextContent("Comida");
    expect(apiMock.planning.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-07"]);
    await waitFor(() => expect(document.getElementById("planning-budget-11")).toHaveFocus());
  });

  it("focuses a rejected budget limit and preserves its value", async () => {
    apiMock.createBudget.mockRejectedValueOnce(new ApiError("Corrige el límite.", 400, {limit: ["El límite debe ser mayor que cero."]}));
    await choosePlanningComposer("Presupuesto");
    const limit = await screen.findByLabelText("Límite");
    fireEvent.change(limit, {target: {value: "300"}});
    fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "2"}});
    const retrySave = screen.getByRole("button", {name: "Guardar presupuesto"});
    retrySave.focus();
    fireEvent.click(retrySave);
    expect(await screen.findByText("El límite debe ser mayor que cero.")).toBeInTheDocument();
    expect(limit).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(limit).toHaveFocus());
    expect(limit).toHaveValue("300");
    expect(retrySave).not.toBeDisabled();
  });

  it("prepares the requested plan once per committed visit under StrictMode", async () => {
    render(<PlanningView />, {reactStrictMode: true});
    await screen.findByLabelText("Mes del plan");
    expect(apiMock.prepare.mock.calls.map(([month]) => month)).toEqual(["2026-07"]);
    expect(apiMock.planning).toHaveBeenCalledOnce();
    expect(apiMock.calendar).toHaveBeenCalledOnce();
  });

  it("reads a restored plan before rendering and never redirects the previous month into history", async () => {
    const page = (month: string) => "/?tab=planning&plan_month=" + month + "&liquidity_account=8";
    window.history.replaceState({}, "", page("2026-07"));
    render(<PlanningView />);
    await screen.findByLabelText("Mes del plan");
    act(() => {
      window.history.replaceState({}, "", page("2026-08"));
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(screen.getByLabelText("Mes del plan")).toHaveValue("2026-08");
    await waitFor(() => expect(apiMock.planning).toHaveBeenCalledTimes(2));
    expect(apiMock.prepare.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-08"]);
    expect(window.location.search).toBe(page("2026-08").slice(1));
  });

  it("updates a budget prepared from the route", async () => {
    const navigate = vi.fn();
    apiMock.planning.mockResolvedValue(planningWithBudget(planningPayload, 9, 300));
    apiMock.updateBudget.mockResolvedValue({ok: true, budget: {id: 9, month: "2026-07", category, limit: 210.5}});
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-07&budget_category=2");
    render(<PlanningView routeKey={routeKey} navigate={navigate} />);

    expect(await screen.findByRole("heading", {name: "Editar presupuesto"})).toBeInTheDocument();
    expect(screen.getByLabelText("Límite")).toHaveValue("300");
    expect(apiMock.updateBudget).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText("Límite"), {target: {value: "210.50"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar presupuesto"}));
    await waitFor(() => expect(apiMock.updateBudget).toHaveBeenCalledWith(9, expect.objectContaining({month: "2026-07", category: "2", limit: "210.50"})));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Presupuesto actualizado."));
    const transition = navigate.mock.calls[navigate.mock.calls.length - 1]?.[1] as {history?: string; search?: URLSearchParams};
    expect(transition.history).toBe("replace");
    expect(transition.search?.has("budget_category")).toBe(false);
  });

  it("clears an invalid budget month without writing", async () => {
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-13&budget_category=2");
    const invalidNavigate = vi.fn();
    render(<PlanningView routeKey="http://localhost/?tab=planning&plan_month=2026-13&budget_category=2" navigate={invalidNavigate} />);
    expect(await screen.findByText(/El mes del presupuesto preparado no es válido/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Elegir categoría y mes"}));
    expect(invalidNavigate).toHaveBeenCalledTimes(1);
    const invalidTransition = invalidNavigate.mock.calls[0]?.[1] as {search?: URLSearchParams};
    expect(invalidTransition.search?.has("budget_category")).toBe(false);
    expect(invalidTransition.search?.get("plan_month")).not.toBe("2026-13");
    expect(apiMock.createBudget).not.toHaveBeenCalled();
    expect(apiMock.updateBudget).not.toHaveBeenCalled();
  });

  it("opens settings for a retired budget category", async () => {
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-07&budget_category=2");
    const retiredPlan = {...planningPayload, categories: planningPayload.categories.map((item) => item.id === 2 ? {...item, active: false} : item)};
    const navigateToSettings = vi.fn();
    apiMock.planning.mockResolvedValueOnce(retiredPlan);
    render(<PlanningView routeKey={routeKey} navigateToSettings={navigateToSettings} />);
    expect(await screen.findByText(/La categoría ya no está disponible como gasto activo/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Revisar categoría"}));
    expect(navigateToSettings).toHaveBeenCalledTimes(1);
    const search = navigateToSettings.mock.calls[0]?.[0] as URLSearchParams;
    expect(Object.fromEntries(search)).toEqual({settings_section: "classification", category: "2"});
    expect(apiMock.createBudget).not.toHaveBeenCalled();
    expect(apiMock.updateBudget).not.toHaveBeenCalled();
  });

  it("cancels a prepared budget without saving", async () => {
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-07&budget_category=2");
    const cancelNavigate = vi.fn();
    apiMock.planning.mockResolvedValueOnce(planningWithBudget(planningPayload, 9, 300));
    render(<PlanningView routeKey={routeKey} navigate={cancelNavigate} />);
    expect(await screen.findByRole("heading", {name: "Editar presupuesto"})).toBeInTheDocument();
    expect(screen.getByLabelText("Límite")).toHaveValue("300");
    expect(apiMock.updateBudget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar edición"}));
    expect(cancelNavigate).toHaveBeenCalledTimes(1);
    const cancelTransition = cancelNavigate.mock.calls[0]?.[1] as {history?: string; search?: URLSearchParams};
    expect(cancelTransition.history).toBe("replace");
    expect(cancelTransition.search?.has("budget_category")).toBe(false);
    expect(apiMock.updateBudget).not.toHaveBeenCalled();
  });

  it("distinguishes the projected margin from the account balance", async () => {
    const plan = {
      ...planningPayload,
      margin: {expected_income: 3000, confirmed_expense: 0, pending_recurring: 0, savings_goal: 0, available: 3000},
      metrics: {...planningPayload.metrics, total_balance: 0, income: 0, expense: 0, net_savings: 0, expected_income: 3000, commitments: 0, savings_goal: 0, safe_to_spend: 3000},
    };
    apiMock.planning.mockResolvedValueOnce(plan);
    render(<PlanningView />);
    const margin = await screen.findByText("Margen mensual previsto");
    const panel = margin.closest(".planning-margin-panel") as HTMLElement;
    expect(panel.querySelector(".planning-margin-lead strong")).toHaveTextContent(/^3\.?000,00\s*€$/);
    expect(panel).toHaveTextContent("Ingresos esperados, incluidos pendientes");
    expect(panel).toHaveTextContent("Gasto confirmado");
    expect(panel).toHaveTextContent("Recurrentes pendientes");
    expect(panel).toHaveTextContent("Objetivo de ahorro");
    expect(panel).not.toHaveTextContent("No equivale al saldo");
  });

  it("masks the savings goal deduction in private mode", async () => {
    const goalPlan = {
      ...planningPayload,
      goal: {...planningPayload.goal, active: true, percentage: 20, target: 600},
      margin: {expected_income: 3000, confirmed_expense: 0, pending_recurring: 0, savings_goal: 600, available: 2400},
      metrics: {...planningPayload.metrics, total_balance: 0, expected_income: 3000, savings_goal: 600, safe_to_spend: 2400},
    };
    const goalView = render(<PlanningResults planning={goalPlan} />);
    const goalPanel = screen.getByText("Margen mensual previsto").closest(".planning-margin-panel")!;
    expect(goalPanel).toHaveTextContent(/600,00/);
    expect(goalPanel).not.toHaveTextContent("reservados");
    setPrivacyMode(true);
    try {
      goalView.rerender(<PlanningResults planning={goalPlan} />);
      expect(goalPanel).not.toHaveTextContent(/(?:600|2400|2\.400|3000|3\.000),00/);
      expect(goalPanel).toHaveTextContent("•••• €");
    } finally {
      setPrivacyMode(false);
    }
  });

  it("uses the plan date for today's calendar entry and the 90-day liquidity window", async () => {
    vi.setSystemTime(new Date(2026, 6, 15, 23, 30));
    try {
      const day = {...calendarPayload.days[0], confirmed: [], forecast: []};
      apiMock.calendar.mockResolvedValue({...calendarPayload, days: [
        {...day, date: "2026-07-15"}, {...day, date: "2026-07-16"},
      ]});
      render(<PlanningView routeKey="/?tab=planning#planning-forecast" />);
      await screen.findByRole("heading", {name: "Calendario financiero"});
      fireEvent.click(screen.getByRole("button", {name: "Cambiar cuenta, fechas y escenario"}));
      expect(screen.getByLabelText("Desde")).toHaveValue("2026-07-16");
      expect(screen.getByLabelText("Desde")).toHaveAttribute("min", "2026-07-16");
      expect(screen.getByLabelText("Hasta")).toHaveValue("2026-08-14");
      expect(screen.getByLabelText("Hasta")).toHaveAttribute("max", "2026-10-13");
      fireEvent.click(screen.getByRole("button", {name: "Calcular"}));
      await waitFor(() => expect(apiMock.liquidity).toHaveBeenCalledWith(account.id, "2026-07-16", "2026-08-14", expect.any(AbortSignal)));
      const current = screen.getByRole("button", {name: /abrir detalle del .*16 de julio/i});
      expect(current).toHaveAttribute("aria-current", "date");
      expect(current).toHaveAttribute("tabindex", "0");
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens and closes calendar day details", async () => {
    apiMock.calendar.mockResolvedValue(calendarPayload);
    render(<PlanningView />);
    expect(await screen.findByRole("heading", {name: "Calendario financiero"})).toBeInTheDocument();
    expect(screen.getByText("julio de 2026", {selector: ".planning-calendar-navigation strong"})).toBeInTheDocument();
    expect(document.querySelector(".planning-calendar-day-amounts .income")).toHaveTextContent(/^\+/);
    expect(document.querySelector(".planning-calendar-day-amounts .expense")).toHaveTextContent(/^−/);
    const day = screen.getByRole("button", {name: /abrir detalle del .*1 de julio/i});
    expect(day).toHaveAttribute("aria-expanded", "false");
    act(() => day.focus());
    fireEvent.click(day);
    expect(day).toHaveAttribute("aria-expanded", "true");
    expect(day).toHaveFocus();
    expect(screen.getByRole("heading", {name: /detalle del 1 de julio/i})).toBeInTheDocument();
    expect(screen.getByText("Confirmado", {selector: ".planning-calendar-item-state"})).toBeInTheDocument();
    expect(screen.getByText("Por verificar", {selector: ".planning-calendar-item-state"})).toBeInTheDocument();
    const close = screen.getByRole("button", {name: "Cerrar detalle"});
    close.focus();
    fireEvent.click(close);
    await waitFor(() => expect(day).toHaveFocus());
    await waitFor(() => expect(screen.queryByRole("heading", {name: /detalle del 1 de julio/i})).not.toBeInTheDocument());
  });

  it("names the requested month on a network failure and keeps the retry and recovery reachable", async () => {
    apiMock.planning.mockRejectedValueOnce(new TypeError("Failed to fetch")).mockResolvedValueOnce(null);
    render(<PlanningView />);
    const message = "No se ha podido cargar el plan de julio de 2026.";
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(message);
    const retry = screen.getByRole("button", {name: "Reintentar"});
    expect(alert.closest(".load-error-panel")).toContainElement(retry);
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", {name: "Reintentar"})).toHaveFocus());
    expect(screen.getByRole("alert")).toHaveTextContent(message);
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    await waitFor(() => expect(screen.getByLabelText("Mes del plan")).toHaveFocus());
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("retries a failed plan load", async () => {
    apiMock.planning.mockRejectedValueOnce(new Error("Plan no disponible"));
    render(<PlanningView />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Plan no disponible");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByRole("heading", {name: "Margen mensual previsto"})).toBeInTheDocument();
    expect(apiMock.planning).toHaveBeenCalledTimes(2);
  });

  it("keeps month focus but closes the selected day even when it also appears in the next grid", async () => {
    apiMock.calendar.mockResolvedValueOnce(calendarPayload).mockResolvedValueOnce({
      ...calendarPayload, month: "2026-06", days: [
        {...calendarPayload.days[0], date: "2026-06-01"}, {...calendarPayload.days[0], in_month: false},
      ],
    });
    const {rerender} = render(<PlanningView routeKey={window.location.href} />);
    await screen.findByRole("button", {name: /Margen previsto/});
    fireEvent.click(screen.getByRole("button", {name: /abrir detalle del .*1 de julio/i}));
    expect(screen.getByRole("heading", {name: /detalle del 1 de julio/i})).toBeInTheDocument();
    const month = screen.getByLabelText("Mes del plan");
    await waitFor(() => expect(apiMock.planning.mock.calls.some(([m]) => m === "2026-07")).toBe(true));
    month.focus();
    await act(async () => {
      window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-06");
      rerender(<PlanningView routeKey={window.location.href} />);
      await Promise.resolve();
    });
    await waitFor(() => expect(apiMock.planning.mock.calls.some(([m]) => m === "2026-06")).toBe(true));
    expect(month).toHaveValue("2026-06");
    expect(await screen.findByRole("button", {name: /abrir detalle del .*1 de junio/i})).toHaveAttribute("tabindex", "0");
    expect(screen.queryByRole("heading", {name: /detalle del 1 de julio/i})).not.toBeInTheDocument();
    expect(month).toHaveFocus();
  });

  it("creates a recurring rule once and focuses its first result", async () => {
    let finish: (() => void) | undefined;
    apiMock.prepare.mockResolvedValueOnce({ok: true, month: "2026-07", created: 1});
    apiMock.planning.mockResolvedValueOnce(planningPayload).mockResolvedValueOnce({
      ...planningWithRecurringRule(planningPayload),
      occurrences: [{id: 120, due_date: "2026-07-20", amount: 12, status: "pending", status_display: "Pendiente", rule: createdRecurringRule}],
    });
    apiMock.createRecurringRule.mockReturnValueOnce(new Promise((resolve) => {
      finish = () => resolve({ok: true, rule: createdRecurringRule});
    }));
    await choosePlanningComposer("Recurrente");

    const save = screen.getByRole("button", {name: "Guardar recurrente"});
    const form = save.closest("form");
    expect(form).not.toBeNull();
    const recurringForm = form as HTMLFormElement;
    for (const name of ["name", "amount", "day_of_month", "start_date", "end_date"]) {
      expect(recurringForm.querySelector(`[name="${name}"]`)).toHaveClass("ui-input");
    }
    expect(recurringForm.querySelector('[name="notes"]')).toHaveClass("ui-textarea");
    for (const name of ["kind", "account", "category", "frequency"]) {
      expect(recurringForm.querySelector(`select[name="${name}"]`)).toHaveClass("ui-select");
    }
    expect(save).toHaveClass(/ui-button--primary/);
    fireEvent.change(within(recurringForm).getByLabelText("Nombre"), {target: {value: "Internet mensual"}});
    fireEvent.change(within(recurringForm).getByLabelText("Importe"), {target: {value: "42"}});
    fireEvent.change(within(recurringForm).getByLabelText("Cuenta"), {target: {value: "1"}});
    fireEvent.change(within(recurringForm).getByLabelText("Categoría"), {target: {value: "2"}});

    save.focus();
    fireEvent.click(save);
    fireEvent.click(save);
    expect(apiMock.createRecurringRule).toHaveBeenCalledOnce();
    const saving = screen.getByRole("button", {name: "Guardando…"});
    expectPendingButton(saving);
    fireEvent.click(saving);
    expect(apiMock.createRecurringRule).toHaveBeenCalledOnce();
    expect(within(recurringForm).getByLabelText("Nombre")).toHaveValue("Internet mensual");
    expect(within(recurringForm).getByLabelText("Importe")).toHaveValue("42");

    finish?.();
    expect(await screen.findByRole("status")).toHaveTextContent("Recurrente guardado.");
    expect(apiMock.prepare).toHaveBeenCalledWith("2026-07");
    expect(apiMock.prepare).toHaveBeenCalledTimes(2);
    expect(document.getElementById("planning-recurring-12")).toHaveTextContent("Servicio de vídeo");
    expect(screen.getByText("Pendiente")).toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Omitir"})).toBeInTheDocument();
    expect(apiMock.createRecurringRule).toHaveBeenCalledWith(expect.objectContaining({name: "Internet mensual", amount: "42", account: "1", category: "2", active: true}));
    expect(apiMock.planning.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-07"]);
    await waitFor(() => expect(document.getElementById("planning-recurring-12")).toHaveFocus());
  });

  it("does not undo a pause made while editing a recurring rule", async () => {
    const paused = {...createdRecurringRule, active: false, lifecycle: "paused" as const};
    apiMock.planning.mockResolvedValueOnce(refreshedPlan).mockResolvedValue({...planningPayload, rules: [paused]});
    apiMock.setRecurringRuleActive.mockResolvedValueOnce({ok: true, rule: paused});
    apiMock.updateRecurringRule.mockResolvedValueOnce({ok: true, rule: paused});
    render(<PlanningView />);
    fireEvent.click(await screen.findByRole("button", {name: "Editar"}));
    fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: "Suscripción de vídeo"}});
    fireEvent.click(screen.getByRole("button", {name: "Pausar"}));
    await screen.findByRole("button", {name: "Reactivar"});
    fireEvent.click(screen.getByRole("button", {name: "Guardar recurrente"}));
    await waitFor(() => expect(apiMock.updateRecurringRule).toHaveBeenCalledOnce());
    const [id, patch] = apiMock.updateRecurringRule.mock.calls[0];
    expect(id).toBe(paused.id);
    expect(patch.name).toBe("Suscripción de vídeo");
    expect({...paused, ...patch}.active).toBe(false);
  });

  it("does not let a pending save overwrite the next recurring edit", async () => {
    const other = {...createdRecurringRule, id: 13, name: "Internet"};
    apiMock.planning.mockResolvedValue({...planningPayload, rules: [createdRecurringRule, other]});
    const update = deferred<{rule: RecurringRule}>();
    apiMock.updateRecurringRule.mockReturnValueOnce(update.promise);
    render(<PlanningView />);
    const [first, second] = await screen.findAllByRole("button", {name: "Editar"});
    fireEvent.click(first);
    fireEvent.click(screen.getByRole("button", {name: "Guardar recurrente"}));
    expect(apiMock.updateRecurringRule).toHaveBeenCalledOnce();
    fireEvent.click(second);
    expect(screen.getByLabelText("Nombre")).toHaveValue(createdRecurringRule.name);
    expect(screen.getByLabelText("Nombre")).toBeDisabled();
    await act(async () => update.resolve({rule: createdRecurringRule}));
    await waitFor(() => expect(second).toBeEnabled());
    fireEvent.click(second);
    expect(screen.getByLabelText("Nombre")).toHaveValue(other.name);
  });

  it.each(["pause", "edit"])("reloads the visible month after a late recurring %s", async (action) => {
    const change = deferred<{ok: true}>();
    apiMock.planning.mockResolvedValueOnce(refreshedPlan).mockResolvedValue(refreshedPlan);
    render(<PlanningView />);
    if (action === "pause") {
      apiMock.setRecurringRuleActive.mockReturnValueOnce(change.promise);
      fireEvent.click(await screen.findByRole("button", {name: "Pausar"}));
    } else {
      apiMock.updateRecurringRule.mockReturnValueOnce(change.promise.then(() => ({rule: createdRecurringRule})));
      fireEvent.click(await screen.findByRole("button", {name: "Editar"}));
      fireEvent.click(screen.getByRole("button", {name: "Guardar recurrente"}));
    }
    fireEvent.change(screen.getByLabelText("Mes del plan"), {target: {value: "2026-08"}});
    await waitFor(() => expect(apiMock.planning).toHaveBeenCalledTimes(2));
    await act(async () => change.resolve({ok: true}));
    expect(apiMock.planning.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-08", "2026-08"]);
  });

  it("preserves focus while pausing and resuming a recurring rule", async () => {
    let finishPause: (() => void) | undefined;
    const activeRule: RecurringRule = {
      ...createdRecurringRule,
      name: "Internet mensual",
      amount: 42,
      day_of_month: 8,
      start_date: "2026-07-08",
      notes: "",
    };
    const activePlan = {...planningPayload, rules: [activeRule]};
    const pausedPlan = {...planningPayload, rules: [{...activeRule, active: false, lifecycle: "paused" as const}]};
    apiMock.planning
      .mockResolvedValueOnce(activePlan)
      .mockResolvedValueOnce(pausedPlan)
      .mockResolvedValueOnce(activePlan);
    apiMock.setRecurringRuleActive.mockReturnValueOnce(new Promise((resolve) => {
      finishPause = () => resolve({ok: true, rule: pausedPlan.rules[0]});
    }));

    render(<PlanningView />);
    const pause = await screen.findByRole("button", {name: "Pausar"});
    pause.focus();
    fireEvent.click(pause);
    await waitFor(() => expect(apiMock.setRecurringRuleActive).toHaveBeenCalledWith(12, false));

    const pending = screen.getByRole("button", {name: "Actualizando recurrente…"});
    expectPendingButton(pending);
    fireEvent.click(pending);
    expect(apiMock.setRecurringRuleActive).toHaveBeenCalledOnce();

    finishPause?.();
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Recurrente pausado."));
    const reactivate = await screen.findByRole("button", {name: "Reactivar"});
    await waitFor(() => expect(reactivate).toHaveFocus());

    fireEvent.click(reactivate);
    await waitFor(() => expect(apiMock.setRecurringRuleActive).toHaveBeenLastCalledWith(12, true));
    await waitFor(() => expect(screen.getByRole("status")).toHaveTextContent("Recurrente reactivado."));
    const pauseAgain = screen.getByRole("button", {name: "Pausar"});
    await waitFor(() => expect(pauseAgain).toHaveFocus());
  });

  it("shows the projection and hands off subscription candidates to rule creation", async () => {
    const navigateToSettings = vi.fn();
    apiMock.planning.mockResolvedValueOnce({
      ...planningPayload,
      projection: {
        as_of: "2026-07-16",
        sufficient: true,
        actual_expense: 420,
        projected_expense: 780,
        projected_savings: 220,
        expense_median: 760,
        delta_vs_median: 20,
        normalized_income: 1000,
        normalized_savings: 220,
        normalized_savings_rate: 22,
        expense_expected_to_date: 390,
        expense_delta_vs_pace: 30,
        method: "Previsión combinada: historial de gasto variable y ritmo confirmado hasta hoy.",
        category_watchlist: [],
      },
      subscription_candidates: [videoCandidate],
    }).mockResolvedValueOnce(planningWithRecurringRule(planningPayload));
    apiMock.createRecurringRule.mockResolvedValueOnce({ok: true, rule: createdRecurringRule});

    render(<PlanningView navigateToSettings={navigateToSettings} />);
    expect(await screen.findByText("Previsión combinada: historial de gasto variable y ritmo confirmado hasta hoy.")).toBeInTheDocument();
    expect(screen.getByText("Servicio de vídeo")).toBeInTheDocument();

    await reviewSuggestion();
    const createCategoryButton = screen.getByRole("button", {name: "Crear regla en Clasificación"});
    createCategoryButton.focus();
    fireEvent.click(createCategoryButton);
    expect(navigateToSettings).toHaveBeenCalledWith(new URLSearchParams([["settings_section", "classification"], ["focus", "new-rule"]]));
    expect(consumeCategoryRuleDraftHandoff()).toEqual(videoCandidate.category_rule_input);
    expect(apiMock.createCategoryRuleFromCandidate).not.toHaveBeenCalled();

    expect(screen.queryByRole("dialog")).toBeNull();
    await reviewSuggestion();
    const createRecurringButton = screen.getByRole("button", {name: "Automatizar como recurrente"});
    createRecurringButton.focus();
    fireEvent.click(createRecurringButton);
    await waitFor(() => expect(apiMock.createRecurringRule).toHaveBeenCalledWith(videoCandidate.recurring_rule_input));
    expect(await screen.findByRole("status")).toHaveTextContent("Recurrente creado para Servicio de vídeo.");
    expect(document.getElementById("planning-recurring-12")).toHaveTextContent("Servicio de vídeo");
    expect(apiMock.planning.mock.calls.map(([month]) => month)).toEqual(["2026-07", "2026-07"]);
  });

  it("records confirmed cost, monthly frequency and next subscription review", async () => {
    const acceptedCandidate = {
      ...videoCandidate,
      review_status: "accepted" as const,
      reviewed_status: "accepted" as const,
      confirmed_annual_cost: 168,
      monthly_periodicity_confirmed: true,
      next_review_date: "2027-01-15",
      reviewed_at: "2026-10-23T12:00:00+02:00",
    };
    apiMock.planning.mockResolvedValueOnce({...planningPayload, subscription_candidates: [videoCandidate]})
      .mockResolvedValueOnce({...planningPayload, subscription_candidates: [acceptedCandidate]});
    render(<PlanningView />);
    await reviewSuggestion();
    expect(screen.getByLabelText("Coste anual confirmado (opcional)")).toBeVisible();
    fireEvent.change(await screen.findByLabelText("Próxima revisión"), {target: {value: "2027-01-15"}});
    fireEvent.change(screen.getByLabelText("Coste anual confirmado (opcional)"), {target: {value: "168"}});
    fireEvent.click(screen.getByLabelText("Confirmo periodicidad mensual"));
    fireEvent.click(screen.getByRole("button", {name: "Aceptar y revisar después"}));
    await waitFor(() => expect(apiMock.reviewSubscription).toHaveBeenCalledWith({
      account_id: account.id,
      normalized_description: videoCandidate.normalized_description,
      evidence_signature: videoCandidate.evidence_signature,
      expected_revision: videoCandidate.review_revision,
      action: "accept",
      next_review_date: "2027-01-15",
      monthly_periodicity_confirmed: true,
      confirmed_annual_cost: "168",
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("Seguimiento guardado para Servicio de vídeo.");
    fireEvent.click(screen.getByText("Decisiones guardadas (1)"));
    expect(screen.getByText(/En seguimiento hasta 15\/01\/2027/)).toBeInTheDocument();
    expect(screen.getByText(/Coste anual confirmado:/)).toHaveTextContent("Coste anual confirmado: 168,00 €");
    expect(apiMock.createRecurringRule).not.toHaveBeenCalled();
  });

  it("shows a dismissed subscription among saved decisions", async () => {
    const reopenedCandidate = {
      ...videoCandidate,
      review_status: "pending" as const,
      reviewed_status: "accepted" as const,
      review_revision: 1,
      review_reason: "material_change" as const,
      next_review_date: "2026-12-08",
      confirmed_annual_cost: 144,
      monthly_periodicity_confirmed: true,
      latest_amount: 850,
      latest_month_median: 850,
    };
    const dismissedCandidate = {
      ...reopenedCandidate,
      review_status: "dismissed" as const,
      reviewed_status: "dismissed" as const,
      review_revision: 2,
      review_reason: "" as const,
      next_review_date: null,
      confirmed_annual_cost: null,
      monthly_periodicity_confirmed: false,
    };
    apiMock.planning.mockResolvedValueOnce({...planningPayload, subscription_candidates: [reopenedCandidate]})
      .mockResolvedValueOnce({...planningPayload, subscription_candidates: [dismissedCandidate]});
    render(<PlanningView />);
    const card = (await screen.findByText("Servicio de vídeo", {selector: ".planning-candidate strong"})).closest("article");
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText("Hay cambios desde la última revisión.")).toBeInTheDocument();
    const sheet = await reviewSuggestion();
    fireEvent.click(sheet.getByRole("button", {name: "Descartar sugerencia"}));
    await waitFor(() => expect(apiMock.reviewSubscription).toHaveBeenCalledWith({
      account_id: account.id,
      normalized_description: videoCandidate.normalized_description,
      evidence_signature: videoCandidate.evidence_signature,
      expected_revision: 1,
      action: "dismiss",
      next_review_date: null,
      monthly_periodicity_confirmed: false,
      confirmed_annual_cost: null,
    }));
    expect(await screen.findByRole("status")).toHaveTextContent("Sugerencia descartada para Servicio de vídeo.");
    await waitFor(() => expect(document.querySelector(".planning-candidate")).toBeNull());
    fireEvent.click(screen.getByText("Decisiones guardadas (1)"));
    const reviewed = screen.getByRole("dialog", {name: "Decisiones guardadas"});
    expect(reviewed).toHaveTextContent("Descartada hasta que haya un cambio relevante");
    expect(within(reviewed).getByText("Descartada", {selector: ".planning-candidate-status"})).toBeVisible();
  });

  it("shows the active classification rule without reviewing the candidate", async () => {
    const candidateWithRule = {...videoCandidate, has_category_rule: true};
    apiMock.planning.mockResolvedValueOnce({...planningPayload, subscription_candidates: [candidateWithRule]});
    const navigateToSettings = vi.fn();
    render(<PlanningView navigateToSettings={navigateToSettings} />);
    const candidateEl = (await screen.findByText("Servicio de vídeo")).closest("article");
    expect(candidateEl).not.toBeNull();
    const sheet = await reviewSuggestion();
    expect(sheet.getByRole("button", {name: "Aceptar y revisar después"})).toBeVisible();
    const activeRule = sheet.getByRole("button", {name: "Regla de clasificación activa"});
    expect(activeRule).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(activeRule);
    expect(screen.getByRole("dialog", {name: "Servicio de vídeo"})).toBeVisible();
    expect(consumeCategoryRuleDraftHandoff()).toBeNull();
    expect(navigateToSettings).not.toHaveBeenCalled();
    expect(apiMock.reviewSubscription).not.toHaveBeenCalled();
  });

  it("uses independent IDs for similar subscription labels", async () => {
    const dottedCandidate = {...videoCandidate, key: "1:servicio.a", normalized_description: "servicio.a", description: "Servicio.a"};
    const spacedCandidate = {...videoCandidate, key: "1:servicio a", normalized_description: "servicio a", description: "Servicio a"};
    apiMock.planning.mockResolvedValueOnce({...planningPayload, subscription_candidates: [dottedCandidate, spacedCandidate]});
    render(<PlanningView />);
    const dates = [];
    for (const candidate of [dottedCandidate, spacedCandidate]) {
      const sheet = await reviewSuggestion(candidate.description);
      dates.push(sheet.getByLabelText("Próxima revisión"));
      fireEvent.click(sheet.getByRole("button", {name: "Cerrar revisión de suscripción"}));
      expect(screen.getByRole("button", {name: "Revisar " + candidate.description})).toHaveFocus();
    }
    expect(new Set(dates.map((input) => input.id)).size).toBe(2);
    dates.forEach((input) => expect(input.closest("label")).toHaveAttribute("for", input.id));
  });

  it("does not offer to create a second recurring rule after a failed plan refresh", async () => {
    apiMock.planning.mockResolvedValueOnce(withCandidate).mockRejectedValueOnce(new Error("Sin respuesta"))
      .mockResolvedValueOnce(refreshedPlan);
    render(<PlanningView />);
    const sheet = await reviewSuggestion();
    fireEvent.click(sheet.getByRole("button", {name: "Automatizar como recurrente"}));
    await screen.findByRole("alert");
    expect(screen.getByRole("button", {name: "Revisar Servicio de vídeo"})).toBeDisabled();
    fireEvent.click(screen.getByRole("button", {name: "Actualizar sugerencias"}));
    await screen.findByText("No hay sugerencias pendientes.");
    expect(apiMock.createRecurringRule).toHaveBeenCalledOnce();
    expect(apiMock.planning).toHaveBeenCalledTimes(3);
  });

  it("restores focus to the heading after automating the last suggestion", async () => {
    let finishRecurring!: () => void;
    apiMock.planning.mockImplementation(async () => apiMock.createRecurringRule.mock.calls.length ? refreshedPlan : withCandidate);
    apiMock.createRecurringRule.mockReturnValueOnce(new Promise((resolve) => {
      finishRecurring = () => resolve({ok: true, rule: createdRecurringRule});
    }));
    render(<PlanningView />);
    await reviewSuggestion();
    const heading = screen.getByRole("heading", {name: "Suscripciones por revisar"});
    vi.spyOn(heading, "getBoundingClientRect").mockReturnValue({top: 10, bottom: 30, left: 0, right: 100, width: 100, height: 20, x: 0, y: 10, toJSON: () => ({})});
    const createButton = await screen.findByRole("button", {name: "Automatizar como recurrente"});
    createButton.focus();
    fireEvent.click(createButton);
    await waitFor(() => expect(apiMock.createRecurringRule).toHaveBeenCalledWith(videoCandidate.recurring_rule_input));
    await act(async () => {
      finishRecurring();
      await Promise.resolve();
      await Promise.resolve();
    });
    await waitFor(() => expect(apiMock.planning).toHaveBeenCalledTimes(2));
    expect(await screen.findByText("No hay sugerencias pendientes.")).toBeInTheDocument();
    expect(document.getElementById("planning-recurring-12")).toHaveTextContent("Servicio de vídeo");
    await waitFor(() => expect(heading).toHaveFocus());
  });

  it("does not move focus into an inactive plan after automating a suggestion", async () => {
    apiMock.planning.mockImplementation(async () => apiMock.createRecurringRule.mock.calls.length ? refreshedPlan : withCandidate);
    let finishInactiveRecurring!: () => void;
    apiMock.createRecurringRule.mockReturnValueOnce(new Promise((resolve) => {
      finishInactiveRecurring = () => resolve({ok: true, rule: createdRecurringRule});
    }));
    const activeView = render(<PlanningView isActive />);
    const initiator = await screen.findByRole("button", {name: "Revisar Servicio de vídeo"});
    await reviewSuggestion();
    fireEvent.click(screen.getByRole("button", {name: "Automatizar como recurrente"}));
    await waitFor(() => expect(apiMock.createRecurringRule).toHaveBeenCalledOnce());
    activeView.rerender(<PlanningView isActive={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect([initiator, document.body]).toContain(document.activeElement);
    const focused: EventTarget[] = [];
    const recordFocus = (event: FocusEvent) => {if (event.target) focused.push(event.target);};
    document.addEventListener("focusin", recordFocus);
    try {
      await act(async () => {finishInactiveRecurring();});
      await waitFor(() => expect(document.querySelector(".planning-candidate")).toBeNull());
      expect(apiMock.planning).toHaveBeenCalledTimes(2);
      expect(focused).not.toContain(screen.getByRole("heading", {name: "Suscripciones por revisar"}));
      expect(focused).not.toContain(screen.getByText("No hay sugerencias pendientes."));
    } finally {
      document.removeEventListener("focusin", recordFocus);
    }
    expect(document.body.querySelector(".planning-feedback")).toBeNull();
    activeView.rerender(<PlanningView isActive />);
    expect(await screen.findByRole("status")).toHaveTextContent("Recurrente creado para Servicio de vídeo.");
  });

  it.each([false, true])("revalidates only the new period after a late goal read (failed refresh: %s)", async (failRefresh) => {
    const septemberPlan: PlanningPayload = {
      ...planningPayload,
      period: {...planningPayload.period, month: "2026-09", start: "2026-09-01", end: "2026-09-30", status: "past", partial: false},
      metrics: {...planningPayload.metrics, start: "2026-09-01", end: "2026-09-30"},
      goal: {...planningPayload.goal, configured: true},
      margin: {...planningPayload.margin, available: 9876.54},
    };
    const augustPlan: PlanningPayload = {
      ...planningPayload,
      period: {...planningPayload.period, month: "2026-08", start: "2026-08-01", end: "2026-08-31", status: "past", partial: false},
      metrics: {...planningPayload.metrics, start: "2026-08-01", end: "2026-08-31"},
      goal: {configured: true, active: true, percentage: 25, minimum: 0, target: 25},
      margin: {...planningPayload.margin, available: 1234.56},
    };
    const augustCalendar: PlanningCalendarPayload = {...calendarPayload, month: "2026-08", period: augustPlan.period, days: []};
    const oldSeptemberRead = deferred<PlanningPayload>();
    let markOldRefreshStarted!: () => void;
    const oldRefreshStarted = new Promise<void>((resolve) => {markOldRefreshStarted = resolve;});
    apiMock.planning.mockImplementation((month, options) => {
      if (month === "2026-09" && (options as RequestInit | undefined)?.cache === "reload") {
        markOldRefreshStarted();
        return oldSeptemberRead.promise;
      }
      if (failRefresh && month === "2026-08" && (options as RequestInit | undefined)?.cache === "reload") throw new Error("Fallo al revalidar agosto.");
      return Promise.resolve(month === "2026-08" ? augustPlan : septemberPlan);
    });
    apiMock.calendar.mockImplementation(async (month) => month === "2026-08" ? augustCalendar : null);
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-09");
    render(<PlanningView />);
    await screen.findByLabelText("Mes del plan");
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "25"}});
    await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"})); });
    await oldRefreshStarted;
    fireEvent.change(screen.getByLabelText("Mes del plan"), {target: {value: "2026-08"}});
    await waitFor(() => expect(apiMock.planning.mock.calls.some(([month]) => month === "2026-08")).toBe(true));
    await waitFor(() => expect(document.querySelector('.planning-view[aria-busy="false"]')).not.toBeNull());
    expect(document.querySelector(".planning-margin-lead strong, .planning-calendar-margin strong")).toHaveTextContent("1234,56");
    expect(document.querySelector(".planning-calendar-navigation strong")).toHaveTextContent("agosto de 2026");
    await act(async () => {oldSeptemberRead.resolve(septemberPlan);});
    expect(await screen.findByRole("status")).toHaveTextContent("Objetivo guardado y margen actualizado.");
    expect(screen.getByLabelText("Mes del plan")).toHaveValue("2026-08");
    expect(document.querySelector(".planning-margin-lead strong, .planning-calendar-margin strong")).toHaveTextContent("1234,56");
    expect(screen.getByText("Periodo cerrado")).toBeInTheDocument();

    expect(apiMock.prepare.mock.calls.map(([month]) => month)).toEqual(["2026-09", "2026-08"]);
    const augustReads = apiMock.planning.mock.calls.filter(([month]) => month === "2026-08");
    expect(augustReads.map(([, options]) => options?.cache)).toEqual([undefined, "reload"]);
  });

  it("ignores stale period reads after refreshing the goal", async () => {
    const staleAugustPlan: PlanningPayload = {
      ...planningPayload,
      period: {...planningPayload.period, month: "2026-08", start: "2026-08-01", end: "2026-08-31", status: "past", partial: false},
      metrics: {...planningPayload.metrics, start: "2026-08-01", end: "2026-08-31"},
      goal: {...planningPayload.goal, configured: true},
      margin: {...planningPayload.margin, available: 9876.54},
    };
    const updatedAugustPlan: PlanningPayload = {
      ...staleAugustPlan,
      goal: {configured: true, active: true, percentage: 25, minimum: 0, target: 25},
      margin: {...staleAugustPlan.margin, available: 1234.56},
    };
    const augustCalendar: PlanningCalendarPayload = {...calendarPayload, month: "2026-08", period: updatedAugustPlan.period, days: []};
    const oldAugustRead = deferred<PlanningPayload>();
    let markOldReadStarted!: () => void;
    const oldReadStarted = new Promise<void>((resolve) => {markOldReadStarted = resolve;});
    apiMock.planning.mockImplementation((month, options) => {
      if (month === "2026-08" && (options as RequestInit | undefined)?.cache !== "reload") {
        markOldReadStarted();
        return oldAugustRead.promise;
      }
      return Promise.resolve(month === "2026-08" ? updatedAugustPlan : planningPayload);
    });
    apiMock.calendar.mockImplementation(async (month) => month === "2026-08" ? augustCalendar : null);
    render(<PlanningView />);
    await screen.findByLabelText("Mes del plan");
    fireEvent.change(screen.getByLabelText("Mes del plan"), {target: {value: "2026-08"}});
    await oldReadStarted;
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "25"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"}));
    expect(await screen.findByRole("status")).toHaveTextContent("Objetivo guardado y margen actualizado.");
    expect(document.querySelector(".planning-margin-lead strong, .planning-calendar-margin strong")).toHaveTextContent("1234,56");
    await act(async () => {oldAugustRead.resolve(staleAugustPlan);});
    await waitFor(() => expect(document.querySelector('.planning-view[aria-busy="false"]')).not.toBeNull());
    expect(screen.getByLabelText("Mes del plan")).toHaveValue("2026-08");
    expect(document.querySelector(".planning-margin-lead strong, .planning-calendar-margin strong")).toHaveTextContent("1234,56");
    expect(document.querySelector(".planning-calendar-navigation strong")).toHaveTextContent("agosto de 2026");
    expect(document.querySelector(".planning-savings-goal")).toHaveTextContent(/Activo.*25\s*%/);
  });

  it("retries the latest margin after skipped occurrences", async () => {
    window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-09");
    const rule = (id: number, name: string) => ({
      id, name, kind: "expense" as const, amount: 50, account, category, frequency: "monthly" as const,
      frequency_display: "Mensual", day_of_month: 12, start_date: "2026-09-08", end_date: "", notes: "",
      active: true, lifecycle: "active" as const, affects_selected_month: true,
    });
    const firstOccurrence: PlanningPayload["occurrences"][number] = {
      id: 9031, amount: 125, due_date: "2026-09-15", status: "pending", status_display: "Pendiente", rule: rule(77, "Suscripción A"),
    };
    const secondOccurrence: PlanningPayload["occurrences"][number] = {
      id: 9032, amount: 85, due_date: "2026-09-20", status: "pending", status_display: "Pendiente", rule: rule(78, "Suscripción B"),
    };
    const initialPlan: PlanningPayload = {
      ...planningPayload,
      period: {...planningPayload.period, month: "2026-09", start: "2026-09-01", end: "2026-09-30", status: "past", partial: false},
      metrics: {...planningPayload.metrics, start: "2026-09-01", end: "2026-09-30"},
      occurrences: [firstOccurrence, secondOccurrence],
    };
    const afterFirstSkip: PlanningPayload = {...initialPlan, occurrences: [secondOccurrence]};
    const oldMarginRead = deferred<PlanningPayload>();
    const oldRevalidation = deferred<PlanningPayload>();
    let markMarginReadStarted!: () => void;
    let markRevalidationStarted!: () => void;
    const marginReadStarted = new Promise<void>((resolve) => {markMarginReadStarted = resolve;});
    const revalidationStarted = new Promise<void>((resolve) => {markRevalidationStarted = resolve;});
    let reads = 0;
    apiMock.planning.mockImplementation(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve(initialPlan);
      if (reads === 2) {
        markMarginReadStarted();
        return oldMarginRead.promise;
      }
      if (reads === 3) return Promise.resolve(afterFirstSkip);
      if (reads === 4) {
        markRevalidationStarted();
        return oldRevalidation.promise;
      }
      if (reads === 5) return Promise.reject(new Error("Carga del plan tras omitir B fallida."));
      return Promise.resolve({...initialPlan, occurrences: [], margin: {...initialPlan.margin, available: 876.54}});
    });
    apiMock.updateSavingsGoal.mockResolvedValue({ok: true, goal: {id: null, percentage: 25, minimum: 0, active: true, updated_at: "2026-09-08T00:00:00Z"}});
    apiMock.occurrenceAction.mockResolvedValue({ok: true, message: "Previsión omitida."});
    try {
      render(<PlanningView />);
      await screen.findByRole("button", {name: "Editar objetivo de ahorro"});
      fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
      fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "25"}});
      await act(async () => { fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"})); });
      await marginReadStarted;

      const occurrencePanel = document.querySelector("#planning-occurrences");
      expect(occurrencePanel).not.toBeNull();
      fireEvent.click(within(occurrencePanel as HTMLElement).getAllByRole("button", {name: /^Omitir$/})[0]);
      const firstDialog = screen.getByRole("dialog", {name: /Suscripción A/});
      fireEvent.click(within(firstDialog).getByRole("button", {name: /^Omitir previsión$/}));
      expect(await screen.findByText("Previsión omitida.")).toBeInTheDocument();
      expect(screen.queryByText("Suscripción A")).not.toBeInTheDocument();
      expect(screen.getByText("Suscripción B")).toBeInTheDocument();

      await act(async () => {oldMarginRead.reject(new Error("GET de margen obsoleto no disponible."));});
      await revalidationStarted;
      fireEvent.click(within(occurrencePanel as HTMLElement).getByRole("button", {name: /^Omitir$/}));
      const secondDialog = screen.getByRole("dialog", {name: /Suscripción B/});
      fireEvent.click(within(secondDialog).getByRole("button", {name: /^Omitir previsión$/}));
      expect(await screen.findByRole("alert")).toHaveTextContent("Carga del plan tras omitir B fallida.");
      expect(screen.getByText("Suscripción B")).toBeInTheDocument();

      await act(async () => {oldRevalidation.reject(new Error("Revalidación anterior fallida."));});
      const retry = await screen.findByRole("button", {name: "Reintentar actualización del margen"});
      expect(retry).toBeVisible();
      expect(screen.getByLabelText("Porcentaje")).toBeDisabled();
      expect(screen.queryByText("Objetivo guardado y margen actualizado.", {exact: true})).not.toBeInTheDocument();
      fireEvent.click(retry);
      expect(await screen.findByText("Objetivo guardado y margen actualizado.")).toBeVisible();
      expect(document.querySelector(".planning-margin-lead strong")).toHaveTextContent(/^876,54 €$/);
      expect(screen.queryByText(/Suscripción [AB]/)).toBeNull();
      expect(apiMock.planning).toHaveBeenCalledTimes(6);
      expect(apiMock.planning.mock.calls[5][0]).toBe("2026-09");
      expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();
      expect(apiMock.occurrenceAction).toHaveBeenCalledTimes(2);
      expect(apiMock.occurrenceAction).toHaveBeenNthCalledWith(1, 9031, "skip");
      expect(apiMock.occurrenceAction).toHaveBeenNthCalledWith(2, 9032, "skip");
    } finally {
      oldMarginRead.reject(new Error("Release pending margin read"));
      oldRevalidation.reject(new Error("Release pending revalidation"));
    }
  });

  it("revalidates the currently selected month after a pending subscription decision", async () => {
    const acceptedCandidate = {
      ...videoCandidate,
      review_status: "accepted" as const,
      reviewed_status: "accepted" as const,
      review_revision: 1,
      next_review_date: "2027-01-15",
    };
    const junePlan = {
      ...planningPayload,
      period: {...planningPayload.period, month: "2026-06", start: "2026-06-01", end: "2026-06-30", as_of: "2026-06-15"},
      subscription_candidates: [videoCandidate],
    };
    const reviewedJunePlan = {...junePlan, subscription_candidates: [acceptedCandidate]};
    apiMock.planning.mockImplementation(async (month, options) => {
      if (month === "2026-06" && (options as RequestInit | undefined)?.cache === "reload") return reviewedJunePlan;
      return month === "2026-06" ? junePlan : {...planningPayload, subscription_candidates: [videoCandidate]};
    });
    let finishReview!: () => void;
    apiMock.reviewSubscription.mockReturnValueOnce(new Promise((resolve) => {
      finishReview = () => resolve({ok: true, idempotent: false});
    }));
    render(<PlanningView />);
    const sheet = await reviewSuggestion();
    fireEvent.click(sheet.getByRole("button", {name: "Aceptar y revisar después"}));
    await waitFor(() => expect(apiMock.reviewSubscription).toHaveBeenCalledOnce());
    fireEvent.click(sheet.getByRole("button", {name: "Cerrar revisión de suscripción"}));
    fireEvent.change(screen.getByLabelText("Mes del plan"), {target: {value: "2026-06"}});
    await waitFor(() => expect(apiMock.planning.mock.calls.some(([month]) => month === "2026-06")).toBe(true));
    await act(async () => {
      finishReview();
      await Promise.resolve();
    });
    await waitFor(() => expect(apiMock.planning.mock.calls.some(([month, options]) => month === "2026-06" && (options as RequestInit | undefined)?.cache === "reload")).toBe(true));
    fireEvent.click(await screen.findByText("Decisiones guardadas (1)"));
    expect(screen.getByText(/En seguimiento hasta 15\/01\/2027/)).toBeInTheDocument();
  });

  it("keeps a budget draft after deletion without patching the removed record", async () => {
    apiMock.planning.mockResolvedValueOnce(planningWithBudget(planningPayload, 42, 300));
    apiMock.deleteBudget.mockResolvedValueOnce({ok: true});
    render(<PlanningView />);
    fireEvent.click(await screen.findByLabelText("Editar presupuesto Comida"));
    fireEvent.change(screen.getByLabelText("Límite"), {target: {value: "310"}});
    fireEvent.click(screen.getByLabelText("Eliminar presupuesto Comida"));
    const dialog = screen.getByRole("dialog", {name: /Eliminar el presupuesto de Comida/});
    fireEvent.click(within(dialog).getByRole("button", {name: "Eliminar presupuesto"}));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(screen.getByRole("heading", {name: "Nuevo presupuesto"})).toBeVisible();
    expect(screen.getByLabelText("Límite")).toHaveValue("310");
    expect(apiMock.createBudget).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Guardar presupuesto"}));
    await waitFor(() => expect(apiMock.createBudget).toHaveBeenCalledWith({month: "2026-07", category: "2", limit: "310"}));
    expect(apiMock.updateBudget).not.toHaveBeenCalled();
  });

  it("releases the last budget confirmation after a failed concurrent margin read", async () => {
    const save = deferred<{ok: true}>();
    const reload = deferred<PlanningPayload>();
    apiMock.updateSavingsGoal.mockReturnValueOnce(save.promise);
    apiMock.deleteBudget.mockResolvedValue({ok: true});
    apiMock.planning.mockResolvedValueOnce(planningWithBudget(planningPayload, 42, 300))
      .mockReturnValueOnce(reload.promise)
      .mockRejectedValueOnce(new Error("Margen sin conexión"))
      .mockResolvedValueOnce(planningPayload);

    render(<PlanningView />);
    await screen.findByLabelText("Mes del plan");
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "25"}});
    fireEvent.click(screen.getByText("Guardar objetivo"));
    fireEvent.click(screen.getByLabelText("Eliminar presupuesto Comida"));
    const dialog = screen.getByRole("dialog", {name: /Eliminar el presupuesto de Comida/});
    fireEvent.click(within(dialog).getByRole("button", {name: /^Eliminar presupuesto$/}));
    await waitFor(() => expect(apiMock.planning).toHaveBeenCalledTimes(2));

    await act(async () => {save.resolve({ok: true}); await save.promise;});
    expect(apiMock.planning).toHaveBeenCalledTimes(3);
    await act(async () => {reload.resolve(planningPayload); await reload.promise;});
    await waitFor(() => expect(dialog).not.toBeInTheDocument(), {container: dialog.parentElement ?? document.body});
    fireEvent.click(screen.getByText("Reintentar actualización del margen"));
    expect(await screen.findByText("Aún no hay presupuestos este mes.")).toBeVisible();
    expect(apiMock.deleteBudget).toHaveBeenCalledOnce();
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();
  });

  it.each([
    {name: "descarta la respuesta antigua", status: 200, failDeleteLoad: false, failRevalidation: false},
    {name: "tolera el GET antiguo fallido", status: 404, failDeleteLoad: false, failRevalidation: false},
    {name: "conserva la carga del borrado al fallar la revalidación", status: 200, failDeleteLoad: false, failRevalidation: true},
    {name: "revalida tras fallar la carga del borrado", status: 200, failDeleteLoad: true, failRevalidation: false},
    {name: "reintenta tras fallar la carga y su revalidación", status: 200, failDeleteLoad: true, failRevalidation: true},
  ])("protects margin after budget deletion — $name", async ({status, failDeleteLoad, failRevalidation}) => {
    const beforeDelete = planningWithBudget(planningPayload, 42, 300);
    const retainedCategory = {...category, id: 3, name: "Transporte", display_name: "Transporte"};
    const retainedBudget = {id: 43, month: beforeDelete.period.month, category: retainedCategory, limit: 100};
    beforeDelete.budgets.push(retainedBudget);
    beforeDelete.budget_progress.push({id: 43, category: retainedCategory, limit: 100, spent: 0, remaining: 100, percent: 0, actual_percent: 0, projected_percent: 0, pace: "normal"});
    const afterDelete: PlanningPayload = {
      ...beforeDelete,
      goal: {configured: true, active: true, percentage: 25, minimum: 0, target: 25},
      budgets: beforeDelete.budgets.filter(({id}) => id !== 42),
      budget_progress: beforeDelete.budget_progress.filter(({id}) => id !== 42),
      margin: {...beforeDelete.margin, available: 4321.09},
    };
    const staleMargin: PlanningPayload = {
      ...beforeDelete,
      goal: afterDelete.goal,
      margin: {...beforeDelete.margin, available: 1234.56},
    };
    const oldRead = deferred<PlanningPayload>();
    let markOldReadStarted!: () => void;
    const oldReadStarted = new Promise<void>((resolve) => {markOldReadStarted = resolve;});
    let reads = 0;
    apiMock.planning.mockImplementation(() => {
      reads += 1;
      if (reads === 1) return Promise.resolve(beforeDelete);
      if (reads === 2) {
        markOldReadStarted();
        return oldRead.promise;
      }
      if (reads === 3 && failDeleteLoad) return Promise.reject(new Error("No se pudo revalidar el plan."));
      if (reads === 4 && failRevalidation) return Promise.reject(new Error("No se pudo revalidar el plan."));
      return Promise.resolve(afterDelete);
    });
    apiMock.deleteBudget.mockResolvedValue({ok: true, message: "Presupuesto eliminado."});

    try {
      render(<PlanningView />);
      await screen.findByRole("button", {name: "Eliminar presupuesto Comida"});
      fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
      fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "25"}});
      fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"}));
      await waitFor(() => expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce());
      await oldReadStarted;

      fireEvent.click(screen.getByRole("button", {name: "Eliminar presupuesto Comida"}));
      const dialog = screen.getByRole("dialog", {name: /Eliminar el presupuesto de Comida/});
      fireEvent.click(within(dialog).getByRole("button", {name: /^Eliminar presupuesto$/}));
      await waitFor(() => expect(apiMock.deleteBudget).toHaveBeenCalledWith(42));
      await waitFor(() => expect(reads).toBe(3));
      if (!failDeleteLoad) await screen.findByText("Presupuesto eliminado.");

      if (status === 200) oldRead.resolve(staleMargin);
      else oldRead.reject(new Error("GET de margen antiguo fallido."));

      if (failDeleteLoad && failRevalidation) {
        const retryMargin = await screen.findByRole("button", {name: "Reintentar actualización del margen"});
        fireEvent.click(retryMargin);
        await waitFor(() => expect(reads).toBe(5));
      }
      await screen.findByText("Objetivo guardado y margen actualizado.");
      expect(screen.getByRole("button", {name: "Eliminar presupuesto Transporte"})).toBeVisible();
      expect(screen.queryByRole("button", {name: "Eliminar presupuesto Comida"})).not.toBeInTheDocument();
      expect(document.querySelector("#planning-budget-42")).toBeNull();
      expect(document.querySelector(".planning-margin-lead strong")).toHaveTextContent(/4321,09/);
      expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();
      expect(apiMock.deleteBudget).toHaveBeenCalledOnce();
      expect(apiMock.prepare).toHaveBeenCalledTimes(failDeleteLoad ? 3 : 2);
    } finally {
      oldRead.reject(new Error("Release pending test read"));
    }
  });
});

describe("AccountsView", () => {
  beforeEach(() => {
    resetAccountsScenario();
  });

  it("shows bank reconnection failures beside the affected connection", async () => {
    apiMock.reconnectBank.mockReset().mockRejectedValueOnce(new Error("No se pudo iniciar la reconexión bancaria."));
    render(<AccountsView accounts={[account]} connections={[{
      id: 5, bank_name: "imagin", bank_country: "ES", status: "needs_reconnect", status_display: "Reconectar",
      sync_status: "error", sync_status_display: "Error", sync_started_at: "", sync_started_at_display: "",
      last_synced_at: "", last_synced_at_display: "", last_error: "HTTP 401", authorized_until: "", accounts: [account],
    }]} bankingConfigured pendingBankReviewCount={0} onOpenReview={() => undefined} refresh={async () => undefined} />);

    const bankPanel = within(document.getElementById("bank-connections")!);
    const reconnectButton = bankPanel.getByRole("button", {name: "Reconectar"});
    expect(reconnectButton).toHaveAccessibleDescription("Reconecta solo desde un dispositivo que tenga instalada la app de este banco.");
    fireEvent.click(reconnectButton);
    expect(bankPanel.getByRole("button", {name: "Abriendo banco…"})).toBeDisabled();
    expect(await bankPanel.findByRole("alert")).toHaveTextContent("No se pudo iniciar la reconexión bancaria.");
    expect(bankPanel.getByRole("button", {name: "Reconectar"})).toBeEnabled();
  });

  it("offers a synchronization retry when a bank connection is still authorized", () => {
    render(<AccountsView accounts={[account]} connections={[{
      id: 5, bank_name: "imagin", bank_country: "ES", status: "authorized", status_display: "Autorizada",
      sync_status: "error", sync_status_display: "Error", sync_started_at: "", sync_started_at_display: "",
      last_synced_at: "", last_synced_at_display: "", last_error: "El proveedor rechazó la hora del servidor.", authorized_until: "", accounts: [account],
    }]} bankingConfigured pendingBankReviewCount={0} onOpenReview={() => undefined} refresh={async () => undefined} />);

    expect(screen.getByRole("button", {name: "Sincronizar imagin"})).toBeEnabled();
    expect(screen.queryByRole("button", {name: "Reconectar"})).not.toBeInTheDocument();
  });

  it("renders accounts, clears bank notices, retries bank directory loading, and redacts private balances", async () => {
    const onOpenReview = vi.fn();
    const refresh = vi.fn(async () => undefined);
    window.history.replaceState({}, "", "/?tab=accounts&bank_notice=connected&bank_message=Conectada");
    render(
      <AccountsView
        accounts={[account]}
        connections={[]}
        bankingConfigured
        pendingBankReviewCount={2}
        onOpenReview={onOpenReview}
        refresh={refresh}
      />,
    );
    expect(screen.getByRole("region", {name: "Resumen de cuentas"})).toBeInTheDocument();
    expect(screen.getByText("Cuenta diaria")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent("Cuenta bancaria conectada. La sincronización está en cola.");
    expect(window.location.search).toBe("?tab=accounts");
    fireEvent.click(screen.getByRole("button", {name: "Revisar 2"}));
    expect(onOpenReview).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", {name: "Conectar banco"}));
    expect(await screen.findByRole("option", {name: "Banco de pruebas"})).toBeInTheDocument();
    expect(apiMock.bankConnectOptions).toHaveBeenCalledOnce();

    resetAccountsScenario();
    apiMock.bankConnectOptions.mockRejectedValueOnce(new Error("Directorio no disponible"));
    render(
      <AccountsView
        accounts={[account]}
        connections={[]}
        bankingConfigured
        pendingBankReviewCount={0}
        onOpenReview={() => undefined}
        refresh={async () => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("button", {name: "Conectar banco"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Directorio no disponible");
    fireEvent.click(screen.getByRole("button", {name: "Cerrar conexión bancaria"}));
    fireEvent.click(screen.getByRole("button", {name: "Conectar banco"}));
    expect(await screen.findByRole("option", {name: "Banco de pruebas"})).toBeInTheDocument();
    expect(apiMock.bankConnectOptions).toHaveBeenCalledTimes(2);

    resetAccountsScenario();
    render(
      <AccountsView
        accounts={[account]}
        connections={[]}
        bankingConfigured={false}
        pendingBankReviewCount={0}
        privateAmounts
        onOpenReview={() => undefined}
        refresh={async () => undefined}
      />,
    );
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(2);
    expect(document.querySelector(".accounts-view")).not.toHaveTextContent(/1[.\s]?250,00/);
  });

  it("prepares a public certificate, confirms ownership and opens the bank chooser after activation", async () => {
    const callback = "https://money.example.org/bancos/enable-banking/callback/";
    apiMock.bankSetup.mockResolvedValue({callback, certificate:null});
    apiMock.prepareBank.mockResolvedValue({callback, certificate:"public certificate"});
    apiMock.activateBank.mockRejectedValueOnce(new Error("Comprueba la contraseña")).mockResolvedValueOnce({ok:true});
    const refresh = vi.fn(async () => undefined);
    const panel = (configured:boolean) => <AccountsView accounts={[]} connections={[]} bankingConfigured={configured}
      canSetupBank pendingBankReviewCount={0} onOpenReview={() => undefined} refresh={refresh} />;
    const view = render(panel(false));
    fireEvent.click(screen.getByRole("button", {name:"Configurar Enable Banking"}));
    fireEvent.click(await screen.findByRole("button", {name:"Crear certificado"}));
    expect(await screen.findByDisplayValue(callback)).toHaveAttribute("readonly");
    expect(screen.getByRole("link", {name:"Descargar certificado público"})).toHaveAttribute("download","cents-public.crt");
    fireEvent.click(screen.getByRole("button", {name:"Ya la he registrado"}));
    fireEvent.change(screen.getByLabelText(/Identificador de la aplicación/), {target:{value:"sample"}});
    const password=screen.getByLabelText("Tu contraseña de Cents");
    const activate=screen.getByRole("button", {name:"Comprobar y elegir banco"});
    fireEvent.change(password, {target:{value:"first attempt"}});
    fireEvent.click(activate);
    expect(await screen.findByRole("alert")).toHaveTextContent("Comprueba la contraseña");
    expect(password).toHaveValue("");
    expect(refresh).not.toHaveBeenCalled();
    fireEvent.change(password, {target:{value:"second attempt"}});
    fireEvent.click(activate);
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    view.rerender(panel(true));
    expect(await screen.findByRole("option", {name:"Banco de pruebas"})).toBeInTheDocument();
  });

  it("handles manual account creation and destructive deletion confirmation", async () => {
    const refresh = vi.fn(async () => undefined);
    render(
      <AccountsView
        accounts={[account]}
        connections={[]}
        bankingConfigured={false}
        pendingBankReviewCount={0}
        onOpenReview={() => undefined}
        refresh={refresh}
      />,
    );
    fireEvent.click(screen.getByRole("button", {name: "Añadir cuenta"}));
    fireEvent.change(await screen.findByLabelText("Nombre"), {target: {value: "Ahorro"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar cuenta"}));
    await waitFor(() => expect(apiMock.createAccount).toHaveBeenCalledWith(expect.objectContaining({name: "Ahorro"})));
    expect(await screen.findByRole("status")).toHaveTextContent("Cuenta creada.");
    expect(refresh).toHaveBeenCalledOnce();

    resetAccountsScenario();
    const deleteRefresh = vi.fn(async () => undefined);
    apiMock.deleteAccount.mockResolvedValue({ok: true});
    render(
      <AccountsView
        accounts={[account]}
        connections={[]}
        bankingConfigured={false}
        pendingBankReviewCount={0}
        onOpenReview={() => undefined}
        refresh={deleteRefresh}
      />,
    );
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Cuenta diaria"}));
    fireEvent.click(screen.getByRole("button", {name: /^Eliminar$/}));
    expect(screen.getByRole("dialog", {name: "¿Eliminar la cuenta «Cuenta diaria»?"})).toHaveTextContent("no se puede deshacer");
    expect(apiMock.deleteAccount).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Eliminar cuenta"}));
    await waitFor(() => expect(apiMock.deleteAccount).toHaveBeenCalledWith(account.id));
    expect(deleteRefresh).toHaveBeenCalledOnce();
  });
});

describe("AccountDetailView reconciliation", () => {
  beforeEach(resetAccountDetailScenario);

  async function renderAccountDetail() {
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
  }

  it("handles detail load retry, bank reconnection, sync refresh draft/focus preservation, and refresh errors", async () => {
    apiMock.accountDetail.mockRejectedValueOnce(new Error("Detalle no disponible"));
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Detalle no disponible");
    fireEvent.click(screen.getByRole("button", {name: "Reintentar"}));
    expect(await screen.findByRole("heading", {name: "Cuenta diaria"})).toBeInTheDocument();
    expect(apiMock.accountDetail).toHaveBeenCalledTimes(2);

    resetAccountDetailScenario();
    const errorConnection = {
      id: 5, bank_name: "Banco conectado", bank_country: "ES", status: "needs_reconnect", status_display: "Necesita reconexión",
      sync_status: "error", sync_status_display: "Error", sync_started_at: "", sync_started_at_display: "",
      last_synced_at: "", last_synced_at_display: "", last_error: "", authorized_until: "", accounts: [account],
    };
    apiMock.accountDetail.mockResolvedValue({...accountDetail, connection: errorConnection});
    const pendingReconnect = deferred<void>();
    const onReconnect = vi.fn().mockReturnValueOnce(pendingReconnect.promise);
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={vi.fn()} onReconnect={onReconnect} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    const bankPanel = document.querySelector<HTMLElement>(".account-detail-bank")!;
    expect(bankPanel).toHaveClass("needs-attention");
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Cuenta diaria"}));
    const menu = screen.getByRole("group", {name: "Acciones de Cuenta diaria"});
    const menuReconnect = within(menu).getByRole("button", {name: "Reconectar"});
    const panelReconnect = within(bankPanel).getByRole("button", {name: "Reconectar"});
    for (const button of [menuReconnect, panelReconnect]) {
      expect(button).toHaveAccessibleDescription("Reconecta solo desde un dispositivo que tenga instalada la app de este banco.");
    }
    fireEvent.click(menuReconnect);
    expect(onReconnect).toHaveBeenCalledWith(errorConnection.id);
    expect(within(bankPanel).getByRole("button", {name: "Abriendo banco…"})).toBeDisabled();
    await act(async () => pendingReconnect.reject(new Error("No se pudo abrir imagin.")));
    expect(within(bankPanel).getByRole("alert")).toHaveTextContent("No se pudo abrir imagin.");
    expect(within(bankPanel).getByRole("button", {name: "Reconectar"})).toBeEnabled();

    resetAccountDetailScenario();
    const successConnection = {
      id: 5, bank_name: "Banco conectado", bank_country: "ES", status: "connected", status_display: "Conectado",
      sync_status: "success", sync_status_display: "Sincronizado", sync_started_at: "", sync_started_at_display: "",
      last_synced_at: "", last_synced_at_display: "", last_error: "", authorized_until: "", accounts: [account],
    };
    const sync = deferred<void>();
    const onSync = vi.fn(() => sync.promise);
    const refresh = deferred<AccountDetail>();
    apiMock.accountDetail.mockResolvedValueOnce({...accountDetail, connection: successConnection}).mockReturnValueOnce(refresh.promise);
    const {container} = render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={onSync} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    expect(document.querySelector(".account-detail-bank")).not.toHaveClass("needs-attention");
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "1000"}});
    const menuTrigger = screen.getByRole("button", {name: "Acciones de Cuenta diaria"});
    fireEvent.click(menuTrigger);
    fireEvent.click(screen.getByRole("button", {name: "Sincronizar"}));
    expect(onSync).toHaveBeenCalledExactlyOnceWith(5);
    expect(apiMock.accountDetail).toHaveBeenCalledOnce();
    expect(screen.getByRole("img", {name: /^Saldo actual: 1250,00\s*€$/})).toBeVisible();
    await act(async () => sync.resolve());
    await waitFor(() => expect(apiMock.accountDetail).toHaveBeenCalledTimes(2));
    expect(screen.getByRole("heading", {name: "Cuenta diaria"})).toBeInTheDocument();
    expect(screen.queryByText("Cargando detalle de cuenta…")).not.toBeInTheDocument();
    expect(container.querySelector(".account-detail")).toHaveAttribute("aria-busy", "true");
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("1000");
    expect(menuTrigger).toHaveFocus();
    await act(async () => { refresh.resolve({...accountDetail, connection: successConnection, account: {...account, balance: 1300}}); await Promise.resolve(); });
    await waitFor(() => expect(container.querySelector(".account-detail")).toHaveAttribute("aria-busy", "false"));
    expect(screen.getByRole("img", {name: /^Saldo actual: 1300,00\s*€$/})).toBeVisible();
    expect(screen.getByRole("heading", {name: "Cuenta diaria"})).toBeInTheDocument();
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("1000");
    expect(menuTrigger).toHaveFocus();

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValueOnce({...accountDetail, connection: successConnection}).mockRejectedValueOnce(new Error("Error de refresco"));
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    fireEvent.click(screen.getByRole("button", {name: "Acciones de Cuenta diaria"}));
    fireEvent.click(screen.getByRole("button", {name: "Sincronizar"}));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Error de refresco.*Se mantienen los datos anteriores/);
    expect(screen.getByRole("heading", {name: "Cuenta diaria"})).toBeInTheDocument();
    expect(screen.queryByText("Cargando detalle de cuenta…")).not.toBeInTheDocument();
  });

  it("separates verified remote bank balance provenance from legacy cache and respects privacy on summary and recent ledger rows", async () => {
    render(<AccountDetailView accountId={account.id} privateAmounts onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(4);

    resetAccountDetailScenario();
    const linkedBase = {
      id: 9,
      display_name: "Cuenta de ahorro",
      remote_balance: 54.3,
      remote_balance_type: "CLBD",
      remote_balance_currency: "EUR",
      remote_balance_reference_date: "2026-10-20",
      balance_updated_at: "2026-10-22T09:30:00+02:00",
      last_transaction_date: "2026-10-22",
      connection_id: 5,
    };
    apiMock.accountDetail.mockResolvedValue({...accountDetail, account: {...account, bank_link: linkedBase}});
    await renderAccountDetail();
    expect(screen.getByLabelText(/^Saldo informado por el banco:/)).toBeInTheDocument();
    expect(screen.getByText("Contable · cierre")).toBeInTheDocument();
    expect(screen.getByText("20/10/2026")).toBeInTheDocument();
    expect(screen.getByText(new Intl.DateTimeFormat("es-ES", {dateStyle: "short", timeStyle: "short", timeZone: "Europe/Madrid"}).format(new Date("2026-10-22T09:30:00+02:00")))).toBeInTheDocument();
    expect(screen.getByText("Saldo actual")).toBeInTheDocument();
    expect(screen.getByText("Saldo según el extracto")).toBeInTheDocument();

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, account: {...account, bank_link: linkedBase}});
    render(<AccountDetailView accountId={account.id} privateAmounts onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    expect(screen.getAllByLabelText("Importe oculto")).toHaveLength(5);
    expect(screen.queryByLabelText(/^Saldo informado por el banco:/)).not.toBeInTheDocument();

    resetAccountDetailScenario();
    const legacyNull: Account = {
      ...account,
      bank_link: {id: 9, display_name: "Cuenta de ahorro", remote_balance: null, remote_balance_type: "", remote_balance_currency: "", remote_balance_reference_date: "", balance_updated_at: "", last_transaction_date: "", connection_id: 5},
    };
    apiMock.accountDetail.mockResolvedValue({...accountDetail, account: legacyNull});
    await renderAccountDetail();
    expect(screen.getByText("Sin verificar")).toBeInTheDocument();

    resetAccountDetailScenario();
    const legacyZero: Account = {
      ...account,
      bank_link: {id: 9, display_name: "Cuenta de ahorro", remote_balance: 0, remote_balance_type: "", remote_balance_currency: "", remote_balance_reference_date: "", balance_updated_at: "", last_transaction_date: "", connection_id: 5},
    };
    apiMock.accountDetail.mockResolvedValue({...accountDetail, account: legacyZero});
    await renderAccountDetail();
    expect(screen.getByText("Sin verificar")).toBeInTheDocument();
    expect(screen.queryByLabelText(/^Saldo informado por el banco:/)).not.toBeInTheDocument();

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, account: {...account, bank_link: {...linkedBase, remote_balance: 0}}});
    await renderAccountDetail();
    expect(screen.getByLabelText("Saldo informado por el banco: 0,00 €")).toBeInTheDocument();

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, recent: [recentTransaction]});
    await renderAccountDetail();
    const row = document.querySelector(".ui-transaction-row");
    expect(row).toBeInTheDocument();
    expect(row).toHaveTextContent("Compra reciente");
    expect(row).toHaveTextContent("-12,50");
    expect(row).toHaveTextContent("Comida");
    expect(row).toHaveTextContent("Cuenta diaria");
    expect(row).not.toHaveTextContent("Acciones");

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, recent: [recentTransaction]});
    render(<AccountDetailView accountId={account.id} privateAmounts onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    const privateRow = document.querySelector(".ui-transaction-row") as HTMLElement;
    expect(within(privateRow).getByLabelText("Importe oculto")).toHaveTextContent("••••••");
    expect(privateRow).not.toHaveTextContent("12,50");
  });

  it("saves balance checks, links reconciliation queues when non-empty, handles pending/retry focus, and resets on account switch", async () => {
    const onOpenTransactions = vi.fn();
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={onOpenTransactions} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    fireEvent.change(screen.getByLabelText("Fecha del extracto"), {target: {value: "2026-07-16"}});
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "1000"}});
    fireEvent.click(screen.getByRole("button", {name: "Comprobar saldo"}));
    await waitFor(() => expect(apiMock.saveReconciliation).toHaveBeenCalledWith(account.id, {date: "2026-07-16", statement_balance: "1000"}));
    expect(await screen.findByText("Hay una diferencia pendiente de revisar.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Revisar movimientos de esta cuenta"}));
    expect(onOpenTransactions).toHaveBeenCalledExactlyOnceWith();

    resetAccountDetailScenario();
    const onOpenReview = vi.fn();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, latest_reconciliation: {
      id: 7,
      date: "2026-07-16",
      statement_balance: 1000,
      ledger_balance: 990,
      difference: 10,
      status: "difference",
      status_display: "Con diferencia",
      created_at: "2026-07-16T10:00:00+02:00",
      current_ledger_balance: 990,
      ledger_change: 0,
      stale: false,
      diagnosis: {pending_bank: 2, pending_imports: 3, possible_duplicates: 1},
    }});
    render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onOpenReview={onOpenReview} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    fireEvent.click(screen.getByRole("button", {name: "Revisar movimientos bancarios pendientes (2)"}));
    fireEvent.click(screen.getByRole("button", {name: "Revisar importaciones pendientes (3)"}));
    fireEvent.click(screen.getByRole("button", {name: "Revisar posibles duplicados (1)"}));
    expect(onOpenReview.mock.calls.map(([search]) => search?.get("focus"))).toEqual(["bank-review", "csv-review", "review-warnings"]);

    resetAccountDetailScenario();
    apiMock.accountDetail.mockResolvedValue({...accountDetail, latest_reconciliation: {
      id: 8,
      date: "2026-07-16",
      statement_balance: 990,
      ledger_balance: 990,
      difference: 0,
      status: "reconciled",
      status_display: "Conciliada",
      created_at: "2026-07-16T10:00:00+02:00",
      current_ledger_balance: 990,
      ledger_change: 0,
      stale: false,
      diagnosis: {pending_bank: 0, pending_imports: 0, possible_duplicates: 0},
    }});
    await renderAccountDetail();
    expect(screen.queryByRole("navigation", {name: "Colas relacionadas con la conciliación"})).not.toBeInTheDocument();

    resetAccountDetailScenario();
    let finishSave!: (value: {ok: true; snapshot: {id: number; date: string; statement_balance: number; ledger_balance: number; difference: number; status: string; status_display: string; created_at: string}}) => void;
    apiMock.saveReconciliation.mockImplementationOnce(() => new Promise((resolve) => {finishSave = resolve;}));
    await renderAccountDetail();
    fireEvent.change(screen.getByLabelText("Fecha del extracto"), {target: {value: "2026-07-16"}});
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "1000"}});
    const submit = screen.getByRole("button", {name: "Comprobar saldo"});
    submit.focus();
    fireEvent.click(submit);
    expectPendingButton(submit);
    fireEvent.click(submit);
    expect(apiMock.saveReconciliation).toHaveBeenCalledOnce();
    finishSave({ok: true, snapshot: {id: 3, date: "2026-07-16", statement_balance: 1000, ledger_balance: 990, difference: 10, status: "difference", status_display: "Con diferencia", created_at: "2026-07-16T10:00:00+02:00"}});
    expect(await screen.findByText("Hay una diferencia pendiente de revisar.")).toBeInTheDocument();
    expect(submit).toHaveFocus();

    resetAccountDetailScenario();
    apiMock.saveReconciliation.mockRejectedValueOnce(new Error("No se pudo guardar la comprobación"));
    await renderAccountDetail();
    fireEvent.change(screen.getByLabelText("Fecha del extracto"), {target: {value: "2026-07-16"}});
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "1000"}});
    const retrySubmit = screen.getByRole("button", {name: "Comprobar saldo"});
    retrySubmit.focus();
    fireEvent.click(retrySubmit);
    expect(await screen.findByRole("alert")).toHaveTextContent("No se pudo guardar la comprobación");
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("1000");
    expect(retrySubmit).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Comprobar saldo"}));
    expect(await screen.findByText("Hay una diferencia pendiente de revisar.")).toBeInTheDocument();
    expect(retrySubmit).toHaveFocus();

    resetAccountDetailScenario();
    const secondAccount = {...account, id: 2, name: "Cuenta ahorro"};
    apiMock.accountDetail.mockImplementation(async (id: number) => id === 2 ? {...accountDetail, account: secondAccount} : accountDetail);
    const view = render(<AccountDetailView accountId={account.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta diaria"});
    fireEvent.change(screen.getByLabelText("Saldo según el extracto"), {target: {value: "1000"}});
    view.rerender(<AccountDetailView accountId={secondAccount.id} onBack={() => undefined} onEdit={() => undefined} onOpenTransactions={() => undefined} onSync={async () => undefined} />);
    await screen.findByRole("heading", {name: "Cuenta ahorro"});
    expect(screen.getByLabelText("Saldo según el extracto")).toHaveValue("");
  });
});
