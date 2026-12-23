import {act, cleanup, renderHook} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {todayInputValue} from "../format";
import type {PlanningPayload} from "../shared/model/planning";
import {usePlanRoute} from "../features/planning/usePlanRoute";

const planning = (categoryActive = true, month = "2026-07") => ({
  period: {month},
  categories: [{id: 2, display_name: "Comida", active: categoryActive, kind: "expense"}],
  budgets: [{id: 9, month, category: {id: 2, display_name: "Comida"}, limit: 300}],
} as unknown as PlanningPayload);

function renderRoute(routeKey: string, payload: PlanningPayload | null) {
  const navigate = vi.fn();
  const rendered = renderHook(() => {
    const route = usePlanRoute(routeKey, true, navigate);
    return {...route, ...route.budgetFor(payload, false)};
  });
  return {...rendered, navigate};
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe("usePlanRoute", () => {
  it("uses the same current month as the server, preserving explicit periods abroad", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-07-31T22:30:00Z"));
    expect(renderRoute("/?tab=planning", null).result.current.selectedMonth).toBe("2026-08");
    vi.setSystemTime(new Date("2026-12-31T22:30:00Z"));
    expect(renderRoute("/?tab=planning", null).result.current.selectedMonth).toBe("2026-12");
    expect(renderRoute("/?tab=planning&plan_month=2027-01", null).result.current.selectedMonth).toBe("2027-01");
  });

  it.each(["2&budget_category=2", "02", "2.0", "9007199254740992", "0", ""])("rejects ambiguous or invalid identifiers (%s)", (id) => {
    const route = renderRoute(`http://localhost/?tab=planning&plan_month=2026-07&budget_category=${id}`, planning());
    expect(route.result.current.preparedBudget).toBeNull();
    expect(route.result.current.issue?.message).toContain("La categoría del presupuesto preparado no es válida");
    expect(route.navigate).not.toHaveBeenCalled();
  });

  it("keeps duplicate months invalid and does not apply the retained month's budget", () => {
    const key = "http://localhost/?tab=planning&plan_month=2026-07&budget_category=2&liquidity_account=8";
    const duplicate = renderRoute(key + "&plan_month=2026-05", planning());
    expect(duplicate.result.current.issue?.message).toContain("El mes del presupuesto preparado no es válido");
    expect(duplicate.navigate).not.toHaveBeenCalled();
    act(() => duplicate.result.current.clearPreparedBudgetRoute());
    expect(duplicate.navigate.mock.calls[0][1].search.getAll("plan_month")).toEqual(["2026-07"]);
    duplicate.unmount();
    const retained = renderRoute(key, planning(true, "2026-06"));
    expect(retained.result.current.preparedBudget).toBeNull();
    expect(retained.result.current.issue?.retry).toBe(true);
    act(() => retained.result.current.clearPreparedBudgetRoute());
    expect(retained.navigate.mock.calls[0][1].search.toString()).toBe("tab=planning&plan_month=2026-07&liquidity_account=8");
  });

  it("clears the same saved suggestion without losing newer liquidity controls", () => {
    const navigate = vi.fn();
    const key = "/?tab=planning&plan_month=2026-07&budget_category=2&liquidity_account=8";
    const route = renderHook((url) => usePlanRoute(url, true, navigate), {initialProps: key});
    const saved = route.result.current.clearPreparedBudgetRoute;
    route.rerender(key + "&liquidity_day=2026-07-14");
    act(saved);
    expect(navigate).toHaveBeenCalledOnce();
    const params = navigate.mock.calls[0][1].search as URLSearchParams;
    expect(params.has("budget_category")).toBe(false);
    expect(params.get("liquidity_day")).toBe("2026-07-14");
    expect(params.get("plan_month")).toBe("2026-07");
    act(saved);
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("only clears the active suggestion once, even if a previous save finishes after navigation", () => {
    const navigate = vi.fn();
    const route = renderHook(({id, isActive}) => usePlanRoute(
      `/?tab=planning&plan_month=2026-07&budget_category=${id}&liquidity_account=8`, isActive, navigate,
    ), {initialProps: {id: 2, isActive: true}});
    const lateClose = route.result.current.clearPreparedBudgetRoute;
    route.rerender({id: 3, isActive: true});
    act(lateClose);
    expect(navigate).not.toHaveBeenCalled();
    act(route.result.current.clearPreparedBudgetRoute);
    route.rerender({id: 3, isActive: true});
    act(route.result.current.clearPreparedBudgetRoute);
    expect(navigate).toHaveBeenCalledOnce();
    expect(navigate.mock.calls[0][1].search.toString()).toBe("tab=planning&plan_month=2026-07&liquidity_account=8");
    route.rerender({id: 2, isActive: false});
    act(route.result.current.clearPreparedBudgetRoute);
    expect(navigate).toHaveBeenCalledOnce();
    route.rerender({id: 2, isActive: true});
    act(lateClose);
    expect(navigate).toHaveBeenCalledOnce();
    const beforeHiding = route.result.current.clearPreparedBudgetRoute;
    route.rerender({id: 2, isActive: false});
    route.rerender({id: 2, isActive: true});
    act(beforeHiding);
    expect(navigate).toHaveBeenCalledOnce();
    act(route.result.current.clearPreparedBudgetRoute);
    expect(navigate).toHaveBeenCalledTimes(2);
  });

  it("resolves valid routes, preserves current month, rejects retired categories, and clears invalid months without writes", () => {
    const valid = renderRoute("http://localhost/?tab=planning&plan_month=2026-07&budget_category=2", planning());
    expect(valid.result.current.preparedBudget).toMatchObject({
      month: "2026-07",
      categoryId: 2,
      categoryName: "Comida",
      existingBudget: {id: 9, limit: 300},
    });
    expect(valid.result.current.issue).toBeNull();
    expect(valid.navigate).not.toHaveBeenCalled();
    valid.unmount();

    const retired = renderRoute("http://localhost/?tab=planning&plan_month=2026-07&budget_category=2", planning(false));
    expect(retired.result.current.preparedBudget).toBeNull();
    expect(retired.result.current.issue?.message).toContain("La categoría ya no está disponible");
    retired.unmount();

    const currentMonth = todayInputValue().slice(0, 7);
    const currentRoute = renderRoute(`http://localhost/?tab=planning&plan_month=${currentMonth}&budget_category=2`, planning(true, currentMonth));
    expect(currentRoute.result.current.preparedBudget).toMatchObject({month: currentMonth, categoryId: 2});
    expect(currentRoute.result.current.selectedMonth).toBe(currentMonth);
    expect(currentRoute.navigate).not.toHaveBeenCalled();
    currentRoute.unmount();

    const invalid = renderRoute("http://localhost/?tab=planning&plan_month=2026-13&budget_category=2", null);
    expect(invalid.result.current.issue?.message).toContain("El mes del presupuesto preparado no es válido");
    expect(invalid.result.current.preparedBudget).toBeNull();
    act(() => invalid.result.current.clearPreparedBudgetRoute());
    expect(invalid.navigate).toHaveBeenCalledOnce();
    const transition = invalid.navigate.mock.calls[0]?.[1];
    const search = transition?.search as URLSearchParams;
    expect(search.has("budget_category")).toBe(false);
    expect(search.get("plan_month")).not.toBe("2026-13");
    invalid.unmount();
  });
});
