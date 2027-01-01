import {jsonBody, request} from "../../shared/api/client";
import type {Budget, LiquidityForecast, PlanningCalendarPayload, PlanningPayload, RecurringRule, SavingsObjective, SavingsObjectiveSummary, SubscriptionCandidate} from "../../shared/model/planning";

const write = <T>(method: "POST" | "PUT" | "PATCH", path: string, input: unknown) =>
  request<T>(path, {method, body: jsonBody(input)});

type SavingsGoalResponse = {
  ok: boolean;
  goal: {id: number | null; percentage: number; minimum: number; active: boolean; updated_at: string};
};
const savingsGoalPath = "/api/settings/savings-goal/";

export type BudgetCopyPreviewItem = {
  category: {id: number; display_name: string; active: boolean; kind: string};
  source_limit: string;
  destination_limit: string | null;
  status: "new" | "existing" | "inactive" | "unsupported";
  can_copy: boolean;
  selected_by_default: boolean;
};

export type BudgetCopyPreview = {
  ok: true;
  source_month: string;
  target_month: string;
  preview_token: string;
  items: BudgetCopyPreviewItem[];
};

export type BudgetCopyResult = {
  ok: true;
  created: number;
  updated: number;
  unchanged: number;
  budget_ids: number[];
};

export type SavingsObjectiveMutation = {
  ok: true;
  objective: SavingsObjective;
  summary: SavingsObjectiveSummary;
  created?: boolean;
};

export type ObjectiveDraft = {
  name: string;
  target_amount: string;
  target_date: string;
  priority: 1 | 2 | 3;
};

export type SavingsObjectiveCreate = ObjectiveDraft & {idempotency_key: string};
export type AnnualReserveCreate = {recurring_rule_id: number; idempotency_key: string};
type ObjectiveRevision = {
  expected_revision: number;
  confirm_overallocation?: boolean;
  confirmed_snapshot?: string;
};

export type SavingsObjectiveUpdate = ObjectiveRevision & Partial<ObjectiveDraft> & {
  recurring_rule_id?: null;
  archived?: boolean;
};
export type SavingsObjectiveAllocation = ObjectiveRevision & {assigned_amount: string};

export const planningApi = {
  savingsGoal: () => request<SavingsGoalResponse>(savingsGoalPath),
  updateSavingsGoal: (input: {percentage: string; minimum: string; active: boolean}) =>
    write<SavingsGoalResponse>("PUT", savingsGoalPath, input),
  createSavingsObjective: (input: SavingsObjectiveCreate | AnnualReserveCreate) =>
    write<SavingsObjectiveMutation>("POST", "/api/planning/savings-objectives/", input),
  updateSavingsObjective: (id: number, input: SavingsObjectiveUpdate) =>
    write<SavingsObjectiveMutation>("PATCH", `/api/planning/savings-objectives/${id}/`, input),
  updateSavingsObjectiveAllocation: (id: number, input: SavingsObjectiveAllocation) =>
    write<SavingsObjectiveMutation>("PUT", `/api/planning/savings-objectives/${id}/allocation/`, input),
  planning: async (month?: string, options?: RequestInit, shouldCache?: (payload: PlanningPayload) => boolean) => {
    const matches = (plan: PlanningPayload) => Boolean(plan?.period?.month && (!month || plan.period.month === month)
      && plan.period.start?.startsWith(plan.period.month + "-"));
    const plan = await request<PlanningPayload>(`/api/planning/${month ? `?month=${encodeURIComponent(month)}` : ""}`,
      options, (value) => matches(value) && (!shouldCache || shouldCache(value)));
    if (!matches(plan)) throw new TypeError();
    return plan;
  },
  calendar: async (month: string, signal?: AbortSignal, cache?: "reload") => {
    const calendar = await request<PlanningCalendarPayload>(`/api/planning/calendar/?month=${encodeURIComponent(month)}`, {signal, cache});
    if (calendar?.month !== month || !Array.isArray(calendar.days)) throw new TypeError();
    return calendar;
  },
  liquidity: (account: number, dateFrom: string, dateTo: string, signal?: AbortSignal) => {
    const params = new URLSearchParams({account: String(account), date_from: dateFrom, date_to: dateTo});
    return request<LiquidityForecast>(`/api/planning/liquidity/?${params}`, {cache: "no-store", signal});
  },
  prepare: (month: string) => write<{ok: true; month: string; created: number}>("POST", "/api/planning/prepare/", {month}),
  createBudget: (input: Record<string, unknown>) => write<{ok: true; budget: Budget}>("POST", "/api/budgets/", input),
  previewBudgetCopy: (sourceMonth: string, targetMonth: string, signal?: AbortSignal) => request<BudgetCopyPreview>(
    `/api/budgets/copy-preview/?source_month=${encodeURIComponent(sourceMonth)}&target_month=${encodeURIComponent(targetMonth)}`,
    {cache: "no-store", signal},
  ),
  copyBudgets: (previewToken: string, selectedCategoryIds: number[]) =>
    write<BudgetCopyResult>("POST", "/api/budgets/copy/", {preview_token: previewToken, selected_category_ids: selectedCategoryIds}),
  updateBudget: (id: number, input: Record<string, unknown>) =>
    write<{ok: true; budget: Budget}>("PATCH", `/api/budgets/${id}/`, input),
  deleteBudget: (id: number) => request<{ok: true; message: string}>(`/api/budgets/${id}/`, {method: "DELETE"}),
  createRecurringRule: (input: Record<string, unknown>) =>
    write<{ok: true; rule: RecurringRule}>("POST", "/api/recurring-rules/", input),
  createCategoryRuleFromCandidate: (input: SubscriptionCandidate["category_rule_input"]) =>
    write<{ok: true}>("POST", "/api/category-rules/", input),
  reviewSubscription: (input: {
    account_id: number;
    normalized_description: string;
    evidence_signature: string;
    expected_revision: number;
    action: "accept" | "dismiss";
    next_review_date: string | null;
    monthly_periodicity_confirmed: boolean;
    confirmed_annual_cost: string | null;
  }) => write<{ok: true; idempotent: boolean}>("POST", "/api/subscription-reviews/", input),
  updateRecurringRule: (id: number, input: Record<string, unknown>) =>
    write<{ok: true; rule: RecurringRule}>("PATCH", `/api/recurring-rules/${id}/`, input),
  setRecurringRuleActive: (id: number, active: boolean) =>
    write<{ok: true; rule: RecurringRule}>("PATCH", `/api/recurring-rules/${id}/`, {active}),
  occurrenceAction: (id: number, action: "confirm" | "skip") => request(`/api/occurrences/${id}/${action}/`, {method: "POST"}),
};
