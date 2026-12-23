import {act, fireEvent, render, screen, within} from "@testing-library/react";
import {expect, it} from "vitest";
import {PlanningCalendar} from "../features/planning/PlanningCalendar";
import type {PlanningCalendarPayload} from "../shared/model/planning";

function month(start: string, value: string, length: number) {
  const days = Array.from({length}, (_, index) => {
    const date = new Date(start);
    date.setUTCDate(date.getUTCDate() + index);
    const iso = date.toISOString().slice(0, 10);
    return {date: iso, in_month: iso.startsWith(value), confirmed: [], forecast: [], income: 0, expense: 0, ending_balance: 0};
  });
  return {month: value, period: {as_of: start}, currency: "EUR", days} as unknown as PlanningCalendarPayload;
}

const july = month("2024-07-01", "2024-07", 17);
const august = month("2024-07-29", "2024-08", 14);

it("labels the columns from the returned week, including a Sunday outside the requested month", () => {
  const {container, rerender} = render(<PlanningCalendar calendar={month("2026-06-28", "2026-07", 35)} />);
  const headers = () => [...container.querySelectorAll(".planning-calendar-weekdays span")].map((day) => day.textContent);
  expect(headers()).toEqual(["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"]);
  expect(container.querySelector('[aria-current="date"]')).toHaveAttribute("data-date", "2026-06-28");
  expect(container.querySelector('[tabindex="0"]')).toHaveAttribute("data-date", "2026-07-01");
  rerender(<PlanningCalendar calendar={july} />);
  expect(headers()).toEqual(["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]);
});

it("keeps a single tab stop and bounds week, arrow and edge navigation within the displayed days", () => {
  const view = render(<PlanningCalendar calendar={july} />);
  const days = screen.getAllByRole("button");
  const stops = () => screen.getAllByRole("button").filter((day) => day.tabIndex === 0);
  expect(stops()).toEqual([days[0]]);
  act(() => days[0].focus());
  const press = (key: string, index: number) => {
    expect(fireEvent.keyDown(document.activeElement!, {key})).toBe(false);
    expect(days[index]).toHaveFocus();
    expect(stops()).toEqual([days[index]]);
  };
  press("ArrowLeft", 0);
  press("End", 6);
  press("ArrowRight", 7);
  press("ArrowDown", 14);
  press("End", 16);
  press("ArrowDown", 16);
  press("ArrowRight", 16);
  press("Home", 14);
  press("ArrowUp", 7);
  press("ArrowLeft", 6);
  press("ArrowUp", 0);
  expect(fireEvent.keyDown(days[0], {key: "Tab"})).toBe(true);
  view.rerender(<PlanningCalendar calendar={august} />);
  expect(stops()).toHaveLength(1);
  expect(stops()[0]).toHaveAttribute("data-date", "2024-08-01");
});

it("keeps the expanded day separate from the cursor and restores its own grid on close", () => {
  const overlapping = month("2024-07-01", "2024-07", 35);
  render(<><PlanningCalendar calendar={overlapping} /><PlanningCalendar calendar={august} /></>);
  const grid = within(screen.getByRole("group", {name: "Calendario de agosto de 2024"}));
  const days = grid.getAllByRole("button");
  fireEvent.click(days[4]);
  fireEvent.keyDown(days[4], {key: "ArrowRight"});
  expect(days[5]).toHaveFocus();
  expect(days[4]).toHaveAttribute("aria-expanded", "true");
  expect(days[4].getAttribute("aria-controls")).toBe(grid.getByRole("article").id);
  fireEvent.click(grid.getByRole("button", {name: "Cerrar detalle"}));
  expect(days[4]).toHaveFocus();
  expect(days[4]).toHaveAttribute("aria-expanded", "false");
  expect(days[4].tabIndex).toBe(0);
  expect(days[5].tabIndex).toBe(-1);
});
