import {act, renderHook, waitFor} from "@testing-library/react";
import {beforeEach, expect, it, vi} from "vitest";
import {usePlanRoute} from "../features/planning/usePlanRoute";
import {useMonthlyPlan} from "../features/planning/useMonthlyPlan";

// vmThreads can reuse useMonthlyPlan with another suite's API mock.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => ({prepare: vi.fn(), planning: vi.fn(), calendar: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: api}));

beforeEach(() => { vi.resetAllMocks(); });

it("retries the plan and calendar together without preparing the same visit again", async () => {
  api.prepare.mockResolvedValue({ok: true, created: 0});
  api.planning.mockRejectedValueOnce(new TypeError()).mockImplementation(async (month) => ({period: {month}}));
  api.calendar.mockRejectedValueOnce(new TypeError()).mockImplementation(async (month) => ({month}));
  const {result, rerender} = renderHook((month) => useMonthlyPlan(true, month), {initialProps: "2026-12"});
  await waitFor(() => expect(result.current.error).toBeTruthy());
  act(result.current.retry);
  await waitFor(() => expect(api.calendar).toHaveBeenCalledOnce());
  expect(result.current.error).toBeTruthy();
  expect(result.current.planning).toBeNull();
  expect(result.current.calendar).toBeNull();
  act(result.current.retry);
  await waitFor(() => expect(result.current.calendar?.month).toBe("2026-12"));
  expect(result.current.planning?.period.month).toBe("2026-12");
  expect(result.current.error).toBe("");
  expect(api.prepare).toHaveBeenCalledOnce();
  expect(api.planning.mock.calls.map(([, options]) => options.cache)).toEqual([undefined, "reload", "reload"]);
  expect(api.calendar.mock.calls.map(([, , cache]) => cache)).toEqual(["reload", "reload"]);

  rerender("2026-11");
  await waitFor(() => expect(result.current.calendar?.month).toBe("2026-11"));
  rerender("2026-12");
  await waitFor(() => expect(result.current.calendar?.month).toBe("2026-12"));
  expect(api.prepare.mock.calls).toEqual([["2026-12"], ["2026-11"], ["2026-12"]]);
});

it("retries a failed preparation even if a previous visit to the same month finishes late", async () => {
  let finish!: () => void;
  api.prepare.mockReturnValueOnce(new Promise((resolve) => {finish = () => resolve({ok: true});}))
    .mockResolvedValueOnce({ok: true}).mockRejectedValueOnce(new TypeError()).mockResolvedValue({ok: true});
  api.planning.mockImplementation(async (month) => ({period: {month}}));
  api.calendar.mockImplementation(async (month) => ({month}));
  const {result, rerender} = renderHook((month) => useMonthlyPlan(true, month), {initialProps: "2026-12"});
  await waitFor(() => expect(api.prepare).toHaveBeenCalledOnce());
  rerender("2026-11");
  await waitFor(() => expect(result.current.calendar?.month).toBe("2026-11"));
  rerender("2026-12");
  await waitFor(() => expect(result.current.error).toBeTruthy());
  await act(async () => finish());
  expect(result.current.planning?.period.month).toBe("2026-11");
  expect(result.current.calendar?.month).toBe("2026-11");
  act(result.current.retry);
  await waitFor(() => expect(result.current.calendar?.month).toBe("2026-12"));
  expect(api.prepare.mock.calls).toEqual([["2026-12"], ["2026-11"], ["2026-12"], ["2026-12"]]);
  expect(api.planning.mock.calls.map(([month]) => month)).toEqual(["2026-11", "2026-12"]);
});

it("keeps a suggested budget pending on the first new frame and cancels hidden plan reads", async () => {
  api.prepare.mockResolvedValue({ok: true, created: 0});
  api.planning.mockResolvedValueOnce({period: {month: "2025-02"}})
    .mockImplementationOnce(() => new Promise(() => {}));
  const february = "/?tab=planning&plan_month=2025-02";
  const march = "/?tab=planning&plan_month=2025-03&budget_category=2";
  const {result, rerender} = renderHook(({key, active}) => {
    const route = usePlanRoute(key, active, vi.fn());
    const plan = useMonthlyPlan(active, route.selectedMonth);
    return {...plan, ...route.budgetFor(plan.planning, plan.loading)};
  }, {initialProps: {key: february, active: true}});
  await waitFor(() => expect(result.current.loading).toBe(false));
  rerender({key: march, active: true});
  expect(result.current.issue).toBeNull();
  expect(result.current.pending).toBe(true);
  await waitFor(() => expect(api.planning).toHaveBeenCalledTimes(2));
  const signal = api.planning.mock.calls[1][1].signal as AbortSignal;
  expect(signal.aborted).toBe(false);
  rerender({key: march, active: false});
  expect(signal.aborted).toBe(true);
});

it("keeps month changes and navigation in sync without echoing history or reloading twice", async () => {
  const navigate = vi.fn();
  api.prepare.mockResolvedValue({ok: true, created: 0});
  api.planning.mockImplementation(async (month) => ({period: {month}}));
  const route = (month: string, isActive = true) => ({
    routeKey: `http://localhost/?tab=planning&plan_month=${month}&liquidity_account=7#planning-candidates-heading`,
    isActive,
  });
  const {result, rerender} = renderHook(({routeKey, isActive}) => {
    const route = usePlanRoute(routeKey, isActive, navigate);
    return {...route, ...useMonthlyPlan(isActive, route.selectedMonth)};
  }, {initialProps: route("2025-02")});
  expect(result.current.selectedMonth).toBe("2025-02");
  expect(navigate).not.toHaveBeenCalled();
  await waitFor(() => expect(result.current.loading).toBe(false));

  act(() => result.current.selectMonth("2025-03"));
  expect(navigate).toHaveBeenCalledWith("planning", {
    history: "replace", hash: "", search: new URLSearchParams("tab=planning&plan_month=2025-03&liquidity_account=7"),
  });
  rerender(route("2025-03"));
  await waitFor(() => expect(result.current.planning?.period.month).toBe("2025-03"));
  rerender(route("2025-02"));
  await waitFor(() => expect(result.current.planning?.period.month).toBe("2025-02"));
  expect(result.current.selectedMonth).toBe("2025-02");
  expect(navigate).toHaveBeenCalledOnce();
  expect(api.planning.mock.calls.map(([month]) => month)).toEqual(["2025-02", "2025-03", "2025-02"]);
  expect(api.planning.mock.calls.some(([, options]) => options.cache === "reload")).toBe(false);

  rerender(route("2025-02", false));
  rerender(route("2025-02"));
  await waitFor(() => expect(api.planning).toHaveBeenCalledTimes(4));
  expect(api.planning.mock.calls[3].slice(0, 2)).toEqual(["2025-02", expect.objectContaining({cache: "reload"})]);
  rerender(route("2025-02", false));
  rerender(route("2025-04"));
  expect(result.current.selectedMonth).toBe("2025-04");
  await waitFor(() => expect(result.current.planning?.period.month).toBe("2025-04"));
  expect(api.planning.mock.calls.filter(([, options]) => options.cache === "reload")).toHaveLength(1);
  expect(api.prepare.mock.calls.map(([month]) => month)).toEqual(["2025-02", "2025-03", "2025-02", "2025-02", "2025-04"]);
  expect(navigate).toHaveBeenCalledOnce();
});

it("refreshes the current month when a save from a previous month finishes", async () => {
  api.prepare.mockResolvedValue({ok: true, created: 0});
  api.planning.mockImplementation(async (month) => ({period: {month}}));
  api.calendar.mockImplementation(async (month) => ({month}));
  const {result, rerender} = renderHook((month) => useMonthlyPlan(true, month), {initialProps: "2025-02"});
  await waitFor(() => expect(result.current.planning?.period.month).toBe("2025-02"));
  const refreshAfterSave = result.current.reload;
  rerender("2025-03");
  await waitFor(() => expect(result.current.planning?.period.month).toBe("2025-03"));
  api.prepare.mockClear();
  api.planning.mockClear();
  api.calendar.mockClear();

  await act(refreshAfterSave);
  expect(api.prepare.mock.calls).toEqual([["2025-03"]]);
  expect(api.planning).toHaveBeenCalledOnce();
  expect(api.planning.mock.calls[0].slice(0, 2)).toEqual(["2025-03", expect.objectContaining({cache: "reload"})]);
  expect(api.calendar.mock.calls.map(([month]) => month)).toEqual(["2025-03"]);
  expect(result.current.planning?.period.month).toBe("2025-03");
  expect(result.current.calendar?.month).toBe("2025-03");
});
