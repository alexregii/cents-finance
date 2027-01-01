import {act, fireEvent, render, screen, within} from "@testing-library/react";
import {expect, it, vi} from "vitest";
import {setPrivacyMode} from "../format";
import {calendarActivity} from "../features/planning/calendarActivity";
import {PlanningCalendar} from "../features/planning/PlanningCalendar";
import type {PlanningCalendarPayload, PlanningPayload} from "../shared/model/planning";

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

it("explains a positive margin warning with the same causes and destinations as the breakdown", () => {
  const planning = {
    period: july.period, rules: [], occurrences: [{due_date: "2024-06-30"}, {due_date: "2024-07-01"}],
    margin: {available: 351.17, confirmed_expense: 1856.56, expected_income: 2759.66, pending_recurring: 0, savings_goal: 551.93},
    budget_progress: [
      {actual_percent: 101, projected_percent: 130}, {actual_percent: 105, projected_percent: 110},
      {actual_percent: 80, projected_percent: 102}, {actual_percent: 100, projected_percent: 100},
    ],
  } as unknown as PlanningPayload;
  const view = () => <PlanningCalendar calendar={july} planning={planning} />;
  const {rerender} = render(view());
  const margin = screen.getByRole("button", {name: /Margen previsto/});
  const causes = ["1 movimiento previsto vencido", "Has superado 2 presupuestos", "Al ritmo actual, superarás 1 presupuesto"];
  expect(margin).toHaveTextContent("351,17");
  expect(margin).not.toHaveTextContent("Margen en negativo");
  causes.forEach(cause => expect(margin).toHaveTextContent(cause));
  fireEvent.click(margin);
  const breakdown = within(screen.getByRole("dialog"));
  causes.forEach((cause, i) => expect(breakdown.getByText(cause).closest("a"))
    .toHaveAttribute("href", i === 0 ? "#planning-occurrences" : "#planning-budgets"));
  try {
    setPrivacyMode(true);
    rerender(view());
    expect(margin).toHaveTextContent("•••• €");
    expect(margin).toHaveTextContent("Acciones que requieren atención");
    expect(margin).not.toHaveTextContent(/351,17|presupuesto|vencido/);
  } finally {setPrivacyMode(false);}
});

it("distinguishes a deficit from a month with no warnings", () => {
  const planning = {period: july.period, rules: [], occurrences: [], budget_progress: [], margin: {available: -0.01}} as unknown as PlanningPayload;
  const view = () => <PlanningCalendar calendar={july} planning={planning} />;
  const {rerender} = render(view());
  const margin = screen.getByRole("button", {name: /Margen previsto/});
  expect(margin).toHaveAccessibleName(/Margen en negativo/);
  planning.margin.available = 0;
  rerender(view());
  expect(margin).toHaveAccessibleName(/^Margen previsto 0,00\s€$/);
});

it("labels the columns from the returned week, including a Sunday outside the requested month", () => {
  const {container, rerender} = render(<PlanningCalendar calendar={month("2026-06-28", "2026-07", 35)} />);
  const headers = () => [...screen.getByRole("group", {name: /Calendario de/}).querySelectorAll(".planning-calendar-weekdays span")].map((day) => day.textContent);
  expect(headers()).toEqual(["Dom", "Lun", "Mar", "Mié", "Jue", "Vie", "Sáb"]);
  expect(container.querySelector('[aria-current="date"]')).toHaveAttribute("data-date", "2026-06-28");
  expect(container.querySelector('[tabindex="0"]')).toHaveAttribute("data-date", "2026-07-01");
  rerender(<PlanningCalendar calendar={july} />);
  expect(headers()).toEqual(["Lun", "Mar", "Mié", "Jue", "Vie", "Sáb", "Dom"]);
});

it("keeps a single tab stop and bounds week, arrow and edge navigation within the displayed days", () => {
  const view = render(<PlanningCalendar calendar={july} />);
  const gridButtons = () => within(screen.getByRole("group", {name: /Calendario de/})).getAllByRole("button");
  const days = gridButtons();
  const stops = () => gridButtons().filter((day) => day.tabIndex === 0);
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
  expect(days[4].getAttribute("aria-controls")).toBe(screen.getByRole("article").id);
  fireEvent.click(within(screen.getByRole("article")).getByRole("button", {name: "Cerrar detalle"}));
  expect(days[4]).toHaveFocus();
  expect(days[4]).toHaveAttribute("aria-expanded", "false");
  expect(days[4].tabIndex).toBe(0);
  expect(days[5].tabIndex).toBe(-1);
});

const subscriptions = [{rule_ids: [7], transaction_ids: ["1"], changed_id: "1", previous_median: 9.99, annual_cost: 119.88}];

function activityMonth() {
  const calendar = month("2024-06-30", "2024-07", 14);
  calendar.period.as_of = "2024-07-03";
  const item = {id: "1", description: "Video", account: "A", kind: "expense", state: "confirmed",
    amount: 10.01, is_transfer: false, date: "2024-07-01"};
  calendar.days[1].confirmed = [item, {...item, id: "2", account: "B", amount: 0.1, rule_id: 8},
    {...item, id: "3", kind: "income", description: "Devolución", amount: 1.03},
    {...item, id: "4", kind: "transfer_in", is_transfer: true}, {...item, id: "5", kind: "transfer_out", is_transfer: true}];
  const forecast = {...item, id: "forecast:7", rule_id: 7, state: "forecast", amount: 0.2};
  calendar.days[0].forecast = [{...forecast, date: "2024-06-30", amount: 400}];
  calendar.days[2].forecast = [{...forecast, date: "2024-07-02"}];
  calendar.days[3].forecast = [{...forecast, id: "forecast:8", date: "2024-07-03", amount: 0.1, rule_id: 8}];
  return calendar;
}

it("uses the ledger illustrations for historical categories, refunds, transfers and future rules", () => {
  const calendar = activityMonth();
  const [paid, linked, refund] = calendar.days[1].confirmed;
  paid.category = {display_name: "Transporte", icon: "ticket"};
  linked.category = {display_name: "Transporte", icon: ""};
  refund.description = "Café";
  refund.is_refund = true;
  const planning = {
    period: calendar.period, margin: {available: 0}, budget_progress: [], occurrences: [],
    rules: [{id: 8, category: {display_name: "Casa", icon: "home"}}],
  } as unknown as PlanningPayload;
  const {container} = render(<PlanningCalendar calendar={calendar} subscriptions={subscriptions} planning={planning} />);
  const icons = (selector: string) => [...container.querySelectorAll(selector + " .ui-movement-illustration use")]
    .map(symbol => symbol.getAttribute("href")?.split("#").pop());
  expect(icons(".planning-calendar-services")).toEqual(["theater", "generic", "house"]);
  expect(icons(".planning-calendar-agenda")).toEqual(["generic", "house"]);
  fireEvent.click(container.querySelector('[data-date="2024-07-01"]')!);
  expect(icons(".planning-calendar-detail")).toEqual(["theater", "metro", "back", "shift", "shift"]);
  fireEvent.click(within(screen.getByRole("article")).getByRole("button", {name: "Café"}));
  expect(icons("dialog")).toEqual(["back"]);
  expect(screen.getByRole("dialog")).not.toHaveTextContent(/Traspaso|[+-]1,03/);
});

it.each([
  ["transfer_out", "Traspaso enviado", "-10,01"],
  ["transfer_in", "Traspaso recibido", "+10,01"],
])("identifies a standalone %s in the day and its sheet, even with amounts hidden", (kind, label, amount) => {
  const calendar = activityMonth();
  const day = calendar.days[1];
  day.confirmed = day.confirmed.filter(item => item.kind === kind || item.id === "1");
  const planning = {period: calendar.period, margin: {available: 0}, budget_progress: [], occurrences: [], rules: []} as unknown as PlanningPayload;
  const view = () => <PlanningCalendar calendar={calendar} planning={planning} />;
  const {container, rerender} = render(view());
  fireEvent.click(container.querySelector('[data-date="2024-07-01"]')!);
  const detail = screen.getByRole("article");
  const transfer = within(detail).getByRole("button", {name: "Video · " + label + " · A"});
  expect(detail).toHaveTextContent(amount);
  expect(within(detail).getByRole("button", {name: "Video"})).toBeVisible();
  try {
    setPrivacyMode(true);
    rerender(view());
    expect(detail).toHaveTextContent(label);
    expect(detail).not.toHaveTextContent("10,01");
    fireEvent.click(transfer);
    const sheet = screen.getByRole("dialog");
    expect(sheet).toHaveTextContent(label);
    expect(sheet).toHaveTextContent("••••");
    expect(sheet).not.toHaveTextContent("10,01");
    setPrivacyMode(false);
    rerender(view());
    expect(sheet).toHaveTextContent(amount);
  } finally {setPrivacyMode(false);}
});

it("sums only expenses in the selected month at cent precision and uses explicit links for recurring payments", () => {
  const calendar = activityMonth();
  expect(calendarActivity(calendar, subscriptions, "all")).toMatchObject({paid: 10.11, due: 0.3});
  const recurring = calendarActivity(calendar, subscriptions, "recurring");
  expect(recurring).toMatchObject({paid: 0.1, due: 0.3});
  expect(recurring.days[1].confirmed.map(item => item.id)).toEqual(["2"]);
  const filtered = calendarActivity(calendar, subscriptions, "subscriptions");
  expect(filtered).toMatchObject({paid: 10.01, due: 0.2, annual: 119.88});
  expect(filtered.days[1].expense).toBe(10.01);
  expect(filtered.days[1].confirmed.map(item => item.id)).toEqual(["1"]);
});

it.each([
  [[], "Coste anual", "0,00"],
  [[undefined], "Coste anual", "144,02"],
  [[true], "Coste anual confirmado", "144,02"],
  [[false], "Estimación anual", "144,02"],
  [[true, true], "Coste anual confirmado", "227,90"],
  [[false, false], "Estimación anual", "227,90"],
  [[true, false], "Coste anual (incluye estimaciones)", "227,90"],
  [[true, undefined], "Coste anual", "227,90"],
] as const)("labels annual costs by source for %j", (flags, label, amount) => {
  const tracked = flags.map((annual_cost_confirmed, index) => ({
    ...subscriptions[0], rule_ids: [7 + index], transaction_ids: [String(1 + index)],
    annual_cost_confirmed, annual_cost: index ? 83.88 : 144.02,
  }));
  render(<PlanningCalendar calendar={activityMonth()} filter="subscriptions" subscriptions={tracked} />);
  fireEvent.click(screen.getByRole("button", {name: /Pendiente de pago/}));
  const summary = within(screen.getByRole("dialog"));
  expect(summary.getByText(label).nextElementSibling).toHaveTextContent(amount + " €");
});

it("fits wide calendar totals without disclosing their length in private mode", () => {
  const view = (annual_cost: number) => <PlanningCalendar calendar={activityMonth()} filter="subscriptions"
    subscriptions={[{...subscriptions[0], annual_cost}]} />;
  const {rerender} = render(view(12_345_678.90));
  fireEvent.click(screen.getByRole("button", {name: /Pendiente de pago/}));
  const total = within(screen.getByRole("dialog")).getByText("Coste anual").nextElementSibling!;
  expect(total).toHaveAttribute("data-amount-width", "medium");
  rerender(view(1_234_567_890_123.45));
  expect(total).toHaveAttribute("data-amount-width", "long");
  expect(total).toHaveTextContent("1.234.567.890.123,45 €");
  try {
    setPrivacyMode(true);
    rerender(view(1_234_567_890_123.45));
    expect(total).not.toHaveAttribute("data-amount-width");
    expect(total).toHaveTextContent("•••• €");
    const masked = total.outerHTML;
    rerender(view(1));
    expect(total.outerHTML).toBe(masked);
  } finally {setPrivacyMode(false);}
});

it("filters the day, shows the prior price and overdue breakdown, and masks all amounts", () => {
  const view = <PlanningCalendar calendar={activityMonth()} subscriptions={subscriptions} filter="subscriptions" />;
  const {container, rerender} = render(view);
  const day = screen.getByRole("button", {name: /1 de julio.*Importe diferente.*Video/});
  fireEvent.click(day);
  expect(screen.getByRole("article")).toHaveTextContent(/Mediana anterior de 9,99/);
  expect(screen.getByRole("article")).not.toHaveTextContent("Saldo de cierre");
  fireEvent.click(screen.getByRole("button", {name: /Pendiente de pago.*0,20/}));
  const sheet = screen.getByRole("dialog");
  expect(sheet).toHaveTextContent(/Video.*2 jul.*Por verificar/);
  expect(sheet).not.toHaveTextContent(/Traspaso|[+-]0,20/);
  expect(within(sheet).getAllByRole("listitem")).toHaveLength(1);
  try {
    setPrivacyMode(true);
    rerender(<PlanningCalendar calendar={activityMonth()} subscriptions={subscriptions} filter="subscriptions" />);
    expect(container.innerHTML).not.toMatch(/119,88|9,99|10,01|0,20/);
    expect(sheet).toHaveTextContent("••••");
  } finally {setPrivacyMode(false);}
});

it("changes months only on horizontal swipes, keeping the filter and closing stale details", () => {
  const onMonth = vi.fn();
  const {rerender} = render(<PlanningCalendar calendar={july} onMonth={onMonth} filter="recurring" />);
  const grid = screen.getByRole("group", {name: /Calendario de/});
  fireEvent.click(within(grid).getAllByRole("button")[1]);
  for (const clientY of [160, 10]) {
    fireEvent.touchStart(grid, {touches: [{clientX: 150, clientY: 0}]});
    fireEvent.touchEnd(grid, {touches: [], changedTouches: [{clientX: 50, clientY}]});
  }
  expect(onMonth.mock.calls).toEqual([["2024-08"]]);
  rerender(<PlanningCalendar calendar={august} onMonth={onMonth} filter="recurring" />);
  expect(screen.getByRole("heading", {name: "Recurrentes"})).toBeVisible();
  expect(screen.queryByRole("article")).toBeNull();
});

it("keeps the selected day until Escape is free to dismiss it", () => {
  const {container} = render(<PlanningCalendar calendar={july} />);
  const day = container.querySelector<HTMLButtonElement>('[data-date="2024-07-03"]')!;
  fireEvent.click(day);
  fireEvent.keyDown(day, {key: "Escape", isComposing: true});
  const handled = new KeyboardEvent("keydown", {key: "Escape", bubbles: true, cancelable: true});
  handled.preventDefault();
  fireEvent(day, handled);
  expect(screen.getByRole("article")).toBeVisible();
  const dialog = render(<dialog open><button>Acción</button></dialog>);
  const button = screen.getByRole("button", {name: "Acción"});
  fireEvent.click(button, {detail: 1});
  fireEvent.keyDown(button, {key: "Escape"});
  expect(screen.getByRole("article")).toBeVisible();
  dialog.unmount();
  fireEvent.keyDown(day, {key: "Escape"});
  expect(screen.queryByRole("article")).toBeNull();
});

it("sorts the agenda without changing the calendar and opens the corresponding day", () => {
  const calendar = activityMonth();
  const larger = calendar.days[3].forecast[0];
  Object.assign(larger, {description: "Piano", amount: 10});
  const {container} = render(<PlanningCalendar calendar={calendar} filter="recurring" />);
  const agenda = within(container.querySelector<HTMLElement>(".planning-calendar-agenda")!);
  expect(agenda.getAllByRole("listitem")[0]).toHaveTextContent("Video");
  fireEvent.click(agenda.getByRole("button", {name: /Ordenar por importe/}));
  expect(agenda.getAllByRole("listitem")[0]).toHaveTextContent("Piano");
  fireEvent.click(agenda.getByRole("button", {name: /Piano/}));
  expect(screen.getByRole("article")).toHaveTextContent(/3 de julio.*Piano.*10,00/);
  fireEvent.keyDown(document, {key: "Escape"});
  expect(container.querySelector('[data-date="2024-07-03"]')).toHaveFocus();
  fireEvent.click(agenda.getByRole("button", {name: /Ordenar por fecha/}));
  expect(agenda.getAllByRole("listitem")[0]).toHaveTextContent("Video");
});

it("shows three paid charges and opens the complete month without stretching the agenda", () => {
  const calendar = activityMonth();
  const day = calendar.days[1];
  day.confirmed = Array.from({length: 10}, (_, index) => ({...day.confirmed[0], id: String(index), rule_id: 7}));
  for (const d of calendar.days) d.forecast = [];
  render(<PlanningCalendar calendar={calendar} filter="subscriptions" subscriptions={subscriptions} />);
  expect(screen.getByRole("button", {name: /Pagado este mes.*100,10/})).toBeVisible();
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
  fireEvent.click(screen.getByRole("button", {name: "Ver los 10 pagos"}));
  expect(within(screen.getByRole("dialog")).getAllByRole("listitem")).toHaveLength(10);
  fireEvent(screen.getByRole("dialog"), new Event("cancel"));
  expect(screen.getAllByRole("listitem")).toHaveLength(3);
});
