import {act, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {useState} from "react";
import {beforeEach, expect, it, vi} from "vitest";
import {MoneyAmountPrivacy} from "../ui/finance/MoneyAmount";
import {PlanningResults, PlanningTracking} from "../features/planning/PlanningResults";
import {useNamedAction} from "../shared/hooks/useAsyncAction";
import type {PlanningPayload} from "../shared/model/planning";

const api = vi.hoisted(() => ({deleteBudget: vi.fn(), occurrenceAction: vi.fn(), setRecurringRuleActive: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: api}));
vi.mock("motion/react", async (importOriginal) => ({
  ...await importOriginal<typeof import("motion/react")>(),
  useReducedMotion: () => reduced,
}));
let reduced = false;

const category = {id: 4, display_name: "Alimentación"};
const rule = {
  id: 8, name: "Compra", amount: 25, kind: "expense", active: true, lifecycle: "active",
  account: {name: "Diaria"}, category, frequency_display: "Mensual", day_of_month: 20,
};
const initial = {
  period: {start: "2026-03-01", as_of: "2026-03-12"},
  budgets: [{id: 1, month: "2026-03", category, limit: 50}],
  budget_progress: [{id: 1, category, limit: 50, spent: 25, remaining: 25, percent: 50, actual_percent: 50, projected_percent: 80}],
  rules: [rule],
  occurrences: [{id: 2, rule, due_date: "2026-03-20", amount: 25}],
} as unknown as PlanningPayload;

function Tracking({isActive = true}: {isActive?: boolean}) {
  const [planning, setPlanning] = useState(initial);
  const actions = useNamedAction("");
  const load = async () => setPlanning((current) => ({
    ...current,
    budget_progress: api.deleteBudget.mock.calls.length ? [] : current.budget_progress,
    occurrences: api.occurrenceAction.mock.calls.length ? [] : current.occurrences,
    rules: api.setRecurringRuleActive.mock.calls.length ? [{...current.rules[0], active: false, lifecycle: "paused"}] : current.rules,
  }));
  return <PlanningTracking planning={planning} selectedMonth="2026-03" load={load} loading={false}
    actions={actions} onEdit={vi.fn()} onBudgetCopySaved={vi.fn()} savedResult={null} onEntryComplete={vi.fn()}
    isActive={isActive} setError={vi.fn()} setStatus={vi.fn()}>
    <button type="button">Otro control</button>
  </PlanningTracking>;
}

beforeEach(() => {vi.clearAllMocks(); reduced = false;});

const margin = {expected_income: 1200, confirmed_expense: 475.37, pending_recurring: 215, savings_goal: 140, available: 369.63};
const plan = {...initial, margin, goal: {configured: true, active: true, target: 140, minimum: 0, percentage: 10}};

it("shows the amounts delivered by the plan and omits zero segments without moving the labels", () => {
  const {container, rerender} = render(<PlanningResults planning={plan} />);
  const breakdown = container.querySelector(".planning-margin-breakdown")!;
  expect(container.querySelector(".planning-margin-lead strong")).toHaveTextContent("369,63");
  expect(breakdown.querySelector('[data-item="confirmed_expense"]')).toHaveTextContent("-475,37");
  expect(breakdown.querySelector('[data-item="pending_recurring"]')).toHaveTextContent("-215,00");
  expect(breakdown.querySelector('[data-item="savings_goal"]')).toHaveTextContent("-140,00");
  expect(container.querySelectorAll(".planning-margin-bar span")).toHaveLength(4);
  expect(screen.queryByText(/Incluye ingresos recurrentes pendientes/)).toBeNull();
  rerender(<PlanningResults planning={{...plan, margin: {...margin, pending_recurring: 0, available: 584.63}}} />);
  expect(container.querySelector('.planning-margin-bar [data-item="pending_recurring"]')).toBeNull();
  expect(breakdown.querySelector('[data-item="pending_recurring"]')).toHaveTextContent("0,00");
  expect(breakdown).not.toHaveTextContent("-0,00");
  expect(container.querySelector(".planning-margin-lead strong")).toHaveTextContent("584,63");
});

it("keeps a shortfall or a refund out of the proportion bar and preserves its sign", () => {
  const shortfall = {...margin, expected_income: 800, available: -30.37};
  const {container, rerender} = render(<PlanningResults planning={{...plan, margin: shortfall}} />);
  expect(container.querySelector(".planning-margin-bar")).toBeNull();
  expect(container.querySelector(".planning-margin-lead strong")).toHaveTextContent("-30,37");
  expect(screen.getByRole("link", {name: "Revisar recurrentes"})).toHaveAttribute("href", "#planning-recurring-rules");
  rerender(<PlanningResults planning={{...plan, margin: {...margin, confirmed_expense: -25.37, available: 870.37}}} />);
  expect(container.querySelector(".planning-margin-bar")).toBeNull();
  expect(container.querySelector('[data-item="confirmed_expense"] dd')).toHaveTextContent(/^25,37/);
});

it("does not send a shortfall caused by the savings goal to an empty recurring list", () => {
  const noRules = {...plan, rules: [], occurrences: [], margin: {...margin, pending_recurring: 0, expected_income: 500, available: -115.37}};
  const {rerender} = render(<PlanningResults planning={noRules} />);
  expect(screen.queryByRole("link", {name: "Revisar recurrentes"})).not.toBeInTheDocument();
  expect(screen.getByRole("link", {name: "Revisar objetivo de ahorro"})).toHaveAttribute("href", "#planning-savings-goal");
  rerender(<PlanningResults planning={{...noRules, margin: {...noRules.margin, savings_goal: 0, expected_income: 400, available: -75.37}}} />);
  expect(screen.getByText("El gasto confirmado supera los ingresos esperados del mes.")).toBeVisible();
  expect(screen.queryByRole("link", {name: "Revisar objetivo de ahorro"})).not.toBeInTheDocument();
});

it("removes inline amounts, bar sizes and announced percentages when privacy is enabled", () => {
  const view = (privacy: boolean) => <MoneyAmountPrivacy.Provider value={privacy}>
    <PlanningResults planning={{...plan, margin: {...margin, expected_income: 1200000, available: 1199169.63}}} />
    <Tracking />
  </MoneyAmountPrivacy.Provider>;
  const {container, rerender} = render(view(false));
  expect(container.querySelector(".planning-margin-bar")).toBeInTheDocument();
  expect(container.querySelector(".planning-margin-lead strong")).toHaveAttribute("data-long-amount");
  expect(screen.getByRole("progressbar")).toHaveAttribute("aria-valuenow", "50");
  rerender(view(true));
  expect(container.querySelector(".planning-margin-bar")).toBeNull();
  expect(screen.queryByRole("progressbar")).toBeNull();
  expect(container.querySelector(".planning-margin-panel")!.innerHTML).not.toMatch(/475[.,]37|169[.,]63|data-long-amount/);
  expect(container.querySelector(".planning-margin-lead strong")).toHaveTextContent("•••• €");
  expect(container.querySelector(".budget-row")).not.toHaveTextContent("cierre estimado");
});

it.each([false, true])("returns to the opener on Escape and to the next surviving action, reduced motion %s", async (reduceMotion) => {
  reduced = reduceMotion;
  render(<Tracking />);
  const remove = screen.getByRole("button", {name: "Eliminar presupuesto Alimentación"});
  fireEvent.click(remove);
  expect(screen.getByRole("button", {name: "Cancelar"})).toHaveFocus();
  fireEvent.keyDown(document, {key: "Escape"});
  await waitFor(() => expect(remove).toHaveFocus());
  expect(api.deleteBudget).not.toHaveBeenCalled();

  const confirm = async (label: string) => {
    const dialog = screen.getByRole("dialog");
    fireEvent.click(within(dialog).getByRole("button", {name: label}));
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
  };
  fireEvent.click(remove);
  await confirm("Eliminar presupuesto");
  expect(api.deleteBudget).toHaveBeenCalledWith(1);
  const skip = screen.getByRole("button", {name: "Omitir"});
  expect(skip).toHaveFocus();
  fireEvent.click(skip);
  await confirm("Omitir previsión");
  expect(api.occurrenceAction).toHaveBeenCalledWith(2, "skip");
  expect(screen.getByRole("button", {name: "Editar"})).toHaveFocus();
});

it.each([false, true])("releases the budget dialog and any pending exit when leaving, confirmed %s", async (confirmed) => {
  let finish!: () => void;
  if (confirmed) api.deleteBudget.mockReturnValueOnce(new Promise<void>((resolve) => {finish = resolve;}));
  const page = (active: boolean) => <>
    <button>Destino</button><button>Inicio</button>
    <div inert={!active}><Tracking isActive={active} /></div>
  </>;
  const {rerender} = render(page(true));
  fireEvent.click(screen.getByRole("button", {name: "Eliminar presupuesto Alimentación"}));
  const dialog = screen.getByRole("dialog");
  if (confirmed) fireEvent.click(within(dialog).getByRole("button", {name: "Eliminar presupuesto"}));
  const destination = screen.getByRole("button", {name: "Destino"});
  destination.focus();
  await act(async () => rerender(page(false)));
  expect(dialog).not.toBeInTheDocument();
  expect(fireEvent.keyDown(document, {key: "Escape"})).toBe(true);
  if (confirmed) await act(async () => finish());
  rerender(page(true));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.deleteBudget).toHaveBeenCalledTimes(confirmed ? 1 : 0);
  expect(screen.getByRole("button", {name: "Omitir"})).toBeEnabled();
  expect(destination).toHaveFocus();
});

it("respects keyboard focus moved away while a rule changes groups", async () => {
  let finish!: () => void;
  api.setRecurringRuleActive.mockReturnValueOnce(new Promise<void>((resolve) => {finish = resolve;}));
  render(<Tracking />);
  fireEvent.click(screen.getByRole("button", {name: "Pausar"}));
  const other = screen.getByRole("button", {name: "Otro control"});
  other.focus();
  await act(async () => finish());
  expect(screen.getByRole("button", {name: "Reactivar"})).toBeInTheDocument();
  expect(other).toHaveFocus();
});

it("returns focus synchronously after cancelling a copy", () => {
  render(<Tracking />);
  const trigger = screen.getByRole("button", {name: "Copiar de otro mes"});
  expect(trigger).toHaveAttribute("aria-haspopup", "dialog");
  fireEvent.click(trigger);
  expect(screen.getByRole("dialog", {name: "Copiar presupuestos de otro mes"})).toBeVisible();
  expect(screen.getByLabelText("Mes de origen")).toHaveFocus();
  fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(trigger).toHaveFocus();
});
