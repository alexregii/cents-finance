import {useLayoutEffect, useMemo, useRef} from "react";
import {t} from "../../shared/i18n/catalog";
import {useRouteKey, type AppNavigation} from "../../shared/lib/navigation";
import {ledgerMonth} from "../../format";
import type {Budget, PlanningPayload} from "../../shared/model/planning";

export type PreparedBudgetTarget = {
  key: string;
  month: string;
  categoryId: number;
  categoryName: string;
  existingBudget: Budget | null;
};

type PreparedBudgetIssue = {
  message: string;
  categoryId?: number;
  retry?: boolean;
};

export const isValidPlanMonth = (value: string | null): value is string => Boolean(
  value && /^\d{4}-(0[1-9]|1[0-2])$/.test(value) && Number(value.slice(0, 4)) > 0,
);

function resolveBudget(search: URLSearchParams, planning: PlanningPayload | null, loading: boolean): {
  preparedBudget: PreparedBudgetTarget | null;
  issue: PreparedBudgetIssue | null;
  pending: boolean;
} {
  const ids = search.getAll("budget_category");
  const categoryId = Number(ids[0]);
  const months = search.getAll("plan_month");
  const month = months[0];
  const empty = {preparedBudget: null, issue: null, pending: false};
  if (!ids.length) return empty;
  if (ids.length !== 1 || !/^[1-9]\d*$/.test(ids[0]) || !Number.isSafeInteger(categoryId)) {
    return {...empty, issue: {message: t("planning.route.invalidCategory")}};
  }
  if (months.length !== 1 || !isValidPlanMonth(month)) {
    return {...empty, issue: {
      message: t("planning.route.invalidMonth"), categoryId,
    }};
  }
  if (loading || !planning) return {...empty, pending: true};
  if (planning.period.month !== month) {
    return {...empty, issue: {message: t("planning.route.monthCheckFailed"), retry: true}};
  }
  const category = planning.categories.find((item) => item.id === categoryId && item.active && item.kind === "expense");
  if (!category) {
    return {...empty, issue: {
      message: t("planning.route.categoryUnavailable"), categoryId,
    }};
  }
  return {...empty, preparedBudget: {
    key: `${month}:${categoryId}`, month, categoryId, categoryName: category.display_name,
    existingBudget: planning.budgets.find((budget) => budget.month === month && budget.category.id === categoryId) ?? null,
  }};
}

export function usePlanRoute(key: string | undefined, isActive: boolean, navigate: AppNavigation["navigate"]) {
  const routeKey = useRouteKey(key);
  const {hash, searchParams: search} = useMemo(() => new URL(routeKey, location.origin), [routeKey]);
  const month = search.get("plan_month");
  const selectedMonth = isValidPlanMonth(month) ? month : ledgerMonth();

  // Other controls can replace the same entry while this suggestion is saving.
  const keyForBudget = JSON.stringify([search.get("__appEntry"), search.getAll("plan_month"), search.getAll("budget_category")]);
  const visit = useMemo(() => ({keyForBudget, isActive}), [keyForBudget, isActive]);
  const active = useRef<{visit: typeof visit; search: URLSearchParams} | null>(null);
  useLayoutEffect(() => {
    if (!visit.isActive) return;
    active.current = {visit, search};
    return () => {active.current = null;};
  }, [visit, search]);

  function selectMonth(next: string, hash = "") {
    if (active.current?.search !== search || next === selectedMonth || !isValidPlanMonth(next)) return;
    const params = new URLSearchParams(search);
    if (next === ledgerMonth() && !params.has("budget_category")) params.delete("plan_month");
    else params.set("plan_month", next);
    navigate("planning", {search: params, hash, history: "replace"});
  }

  function clearPreparedBudgetRoute() {
    if (active.current?.visit !== visit || !search.has("budget_category")) return;
    const params = new URLSearchParams(active.current.search);
    active.current = null;
    params.delete("budget_category");
    if (isValidPlanMonth(month)) params.set("plan_month", month);
    else params.delete("plan_month");
    navigate("planning", {search: params, history: "replace"});
  }

  const budgetFor = (plan: PlanningPayload | null, loading: boolean) => resolveBudget(search, plan, loading);
  return {routeKey, hash, search, selectedMonth, selectMonth, clearPreparedBudgetRoute, budgetFor};
}
