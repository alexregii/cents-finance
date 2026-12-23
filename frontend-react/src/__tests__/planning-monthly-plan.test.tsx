import {act, render, renderHook, waitFor} from "@testing-library/react";
import {expect, it, vi} from "vitest";
import {navigateRoute} from "../shared/lib/navigation";
import {usePlanRoute} from "../features/planning/usePlanRoute";
import {useMonthlyPlan} from "../features/planning/useMonthlyPlan";
import {useFocusPlanningRouteTarget} from "../features/planning/focusPlanningResult";

// vmThreads can reuse useMonthlyPlan with another suite's API mock.
vi.hoisted(() => vi.resetModules());
const api = vi.hoisted(() => ({prepare: vi.fn(), planning: vi.fn(), calendar: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: api}));

it("waits for the linked month before focusing a recurring rule, even if the previous month lists it", () => {
  const route = "/?tab=planning&plan_month=2026-04#planning-recurring-3";
  function Month({month}: {month: string}) {
    useFocusPlanningRouteTarget(route, true, month);
    return <article id="planning-recurring-3" tabIndex={-1}>{month}</article>;
  }
  const view = render(<Month month="2026-03" />);
  expect(view.getByRole("article")).not.toHaveFocus();
  view.rerender(<Month month="2026-04" />);
  expect(view.getByRole("article")).toHaveFocus();
});

it("starts from the route and cancels superseded plan and calendar reads without publishing stale errors", async () => {
  let failPlan!: (reason: Error) => void;
  let finishCalendar!: () => void;
  api.prepare.mockResolvedValue({ok: true, created: 0});
  api.planning.mockReturnValueOnce(new Promise((_, reject) => {failPlan = reject;}))
    .mockImplementation(async (month) => ({period: {month}}));
  api.calendar.mockReturnValueOnce(new Promise((resolve) => {finishCalendar = () => resolve({month: "2026-05"});}))
    .mockImplementation(async (month) => ({month}));

  window.history.replaceState({}, "", "/?tab=planning&plan_month=2026-04");
  const {result, unmount} = renderHook(() => {
    const route = usePlanRoute(undefined, true, (tab, transition) => navigateRoute({tab, ...transition}));
    return {...route, ...useMonthlyPlan(true, route.selectedMonth)};
  });
  await waitFor(() => expect(api.planning).toHaveBeenCalledOnce());
  const [, {signal}, cacheIfCurrent] = api.planning.mock.calls[0];
  expect(cacheIfCurrent()).toBe(true);
  // Clearing an HTML month input produces an empty value. Preparing a month is a write.
  act(() => result.current.selectMonth(""));
  expect(result.current.selectedMonth).toBe("2026-04");
  expect(api.prepare).toHaveBeenCalledOnce();
  expect(signal.aborted).toBe(false);
  act(() => result.current.selectMonth("2026-05"));
  await waitFor(() => expect(api.calendar).toHaveBeenCalledOnce());
  expect(signal.aborted).toBe(true);
  expect(cacheIfCurrent()).toBe(false);
  const calendarSignal = api.calendar.mock.calls[0][1] as AbortSignal;
  act(() => result.current.selectMonth("2026-04"));
  await waitFor(() => expect(result.current.loading).toBe(false));
  expect(calendarSignal.aborted).toBe(true);
  await act(async () => {
    failPlan(new Error("Consulta anterior"));
    finishCalendar();
  });
  expect(api.prepare.mock.calls.map(([month]) => month)).toEqual(["2026-04", "2026-05", "2026-04"]);
  expect(result.current.planning?.period.month).toBe("2026-04");
  expect(result.current.calendar?.month).toBe("2026-04");
  expect(result.current.error).toBe("");
  unmount();
  expect(api.planning.mock.calls[2][1].signal.aborted).toBe(true);
  window.history.replaceState({}, "", "/");
});
