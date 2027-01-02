import {act, fireEvent, render, renderHook, waitFor} from "@testing-library/react";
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

it("focuses a section once per visit and respects focus moved during a monthly retry", () => {
  function Plan({entry, month}: {entry: number; month?: string}) {
    useFocusPlanningRouteTarget(`/?tab=planning&__appEntry=${entry}#planning-forecast`, true, month);
    return <><button>Volver</button><article id="planning-forecast" tabIndex={-1} /></>;
  }
  const view = render(<Plan entry={1} />);
  const back = view.getByRole("button");
  const forecast = view.getByRole("article");
  view.rerender(<Plan entry={1} month="2026-04" />);
  expect(forecast).toHaveFocus();
  view.rerender(<Plan entry={1} />);
  back.focus();
  view.rerender(<Plan entry={1} month="2026-05" />);
  expect(back).toHaveFocus();
  view.rerender(<Plan entry={2} month="2026-05" />);
  expect(forecast).toHaveFocus();
});

it("only returns to a section link for the same visit and month", () => {
  function Plan({hash = "", month = "2026-04", active = true}) {
    const remember = useFocusPlanningRouteTarget(`/?tab=planning&plan_month=${month}${hash}`, active, month);
    return <section id="planning-all" tabIndex={-1}>
      {hash === "#planning-savings" ? <article id="planning-savings" tabIndex={-1} /> :
        <nav className="planning-sections"><a href="#planning-savings" onClick={event => {
          remember(event);
          event.preventDefault();
        }}>Ahorro y metas</a></nav>}
    </section>;
  }
  const view = render(<Plan />);
  const link = () => view.getByRole("link");
  const calendar = view.container.querySelector("#planning-all");
  const open = () => view.rerender(<Plan hash="#planning-savings" />);
  const back = () => view.rerender(<Plan hash="#planning-all" />);
  const historyReturn = () => {
    fireEvent.click(link());
    open();
    view.rerender(<Plan />);
  };
  historyReturn();
  fireEvent(window, new HashChangeEvent("hashchange"));
  expect(link()).toHaveFocus();
  historyReturn();
  view.rerender(<Plan month="2026-05" />);
  fireEvent(window, new HashChangeEvent("hashchange"));
  expect(link()).not.toHaveFocus();
  view.rerender(<Plan />);
  fireEvent.click(link());
  open();
  expect(view.getByRole("article")).toHaveFocus();
  back();
  expect(link()).toHaveFocus();
  open();
  back();
  expect(calendar).toHaveFocus();
  fireEvent.click(link(), {ctrlKey: true});
  open();
  back();
  expect(calendar).toHaveFocus();
  fireEvent.click(link());
  open();
  view.rerender(<Plan hash="#planning-savings" active={false} />);
  back();
  expect(calendar).toHaveFocus();
  fireEvent.click(link());
  open();
  view.rerender(<Plan hash="#planning-all" month="2026-05" />);
  expect(calendar).toHaveFocus();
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
