import {act, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {afterEach, expect, it, vi} from "vitest";
import type {ComponentProps} from "react";
import {PlanningForms as Forms} from "../features/planning/PlanningForms";
import {useNamedAction} from "../shared/hooks/useAsyncAction";
import {ApiError} from "../shared/api/client";
import type {Budget, PlanningPayload, RecurringRule} from "../shared/model/planning";

const api = vi.hoisted(() => ({createBudget: vi.fn(), updateBudget: vi.fn(), createRecurringRule: vi.fn(), updateRecurringRule: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: api}));

const month = "2026-03";
const food = {id: 3, display_name: "Comida", active: true, kind: "expense"};
const existingBudget = {id: 11, month, category: food, limit: 34} as Budget;
const planning = {categories: [food], accounts: [], budgets: [existingBudget], rules: [], period: {month, as_of: "2026-03-08"}} as unknown as PlanningPayload;
const suggestion = {key: month + ":3", month, categoryId: 3, categoryName: "Comida", existingBudget: null};
const props = {
  planning, selectedMonth: month, request: null,
  onClose: vi.fn(), onSaved: vi.fn(),
};
const limit = () => screen.getByRole<HTMLInputElement>("textbox", {name: /Límite/});

function PlanningForms(props: Omit<ComponentProps<typeof Forms>, "actions">) {
  const actions = useNamedAction("");
  return <Forms {...props} actions={actions} />;
}

afterEach(() => { vi.clearAllMocks(); });

it("protects only changed drafts, including after closing or switching editors", () => {
  const {container} = render(<PlanningForms {...props} request={{kind: "recurring"}} />);
  const pending = () => container.querySelector('[data-unsaved-draft="planning"]');
  expect(pending()).toBeNull();
  const name = screen.getByLabelText("Nombre");
  fireEvent.change(name, {target: {value: "Internet"}});
  expect(pending()).not.toBeNull();
  fireEvent.change(name, {target: {value: ""}});
  expect(pending()).toBeNull();
  fireEvent.change(name, {target: {value: "Internet"}});
  fireEvent.click(screen.getByRole("button", {name: "Nuevo presupuesto"}));
  fireEvent.change(limit(), {target: {value: "50"}});
  fireEvent.click(screen.getByRole("button", {name: "Cerrar presupuesto"}));
  expect(pending()).not.toBeNull();
  for (const label of ["Nuevo recurrente", "Nuevo presupuesto"]) {
    fireEvent.click(screen.getByRole("button", {name: label}));
    expect(pending()).not.toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Cancelar"}));
  }
  expect(pending()).toBeNull();
});

it("keeps a manually selected month and limit when arriving from Statistics", () => {
  const view = render(<PlanningForms {...props} />);
  fireEvent.click(screen.getByRole("button", {name: "Nuevo presupuesto"}));
  fireEvent.change(screen.getByLabelText(/Mes/), {target: {value: "2026-02"}});
  fireEvent.change(limit(), {target: {value: "71.50"}});
  view.rerender(<PlanningForms {...props} preparedBudget={suggestion} />);
  expect(screen.getByText(/Se conservó el borrador/)).toBeTruthy();
  expect(screen.getByLabelText<HTMLInputElement>(/Mes/).value).toBe("2026-02");
  expect(limit().value).toBe("71.50");
  expect(document.activeElement).toBe(limit());
  expect(screen.getByRole<HTMLSelectElement>("combobox", {name: /Categoría/}).value).toBe("");
  expect(api.createBudget).not.toHaveBeenCalled();
});

it("focuses the limit when a suggestion arrives with an explicit budget edit and keeps the requested budget", () => {
  const edit = {id: 5, month: "2026-02", category: food, limit: 26} as Budget;
  const request = {kind: "budget", month: edit.month, edit} as const;
  render(<PlanningForms {...props} request={request} preparedBudget={suggestion} />);
  expect(screen.getByLabelText("Mes")).toHaveValue("2026-02");
  expect(limit()).toHaveValue("26");
  expect(limit()).toHaveFocus();
  expect(screen.getByText(/Se conservó el borrador/)).toBeInTheDocument();
  expect(api.updateBudget).not.toHaveBeenCalled();
});

it("keeps the recurring editor open when Escape cancels text composition", () => {
  render(<PlanningForms {...props} request={{kind: "recurring"}} />);
  const name = screen.getByLabelText("Nombre");
  fireEvent.keyDown(name, {key: "Escape", isComposing: true});
  expect(name).toHaveFocus();
  fireEvent.keyDown(name, {key: "Escape"});
  expect(screen.queryByLabelText("Nombre")).toBeNull();
});

it("restores keyboard focus when reopening a requested recurring form", () => {
  render(<PlanningForms {...props} request={{kind: "recurring"}} />);
  expect(screen.getByLabelText("Nombre")).toHaveFocus();
  fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: "Internet"}});
  fireEvent.click(screen.getByRole("button", {name: "Cerrar recurrente"}));
  expect(screen.getByRole("button", {name: "Nuevo recurrente"})).toHaveFocus();
  expect(screen.queryByLabelText("Nombre")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Nuevo recurrente"}));
  expect(screen.getByLabelText("Nombre")).toHaveValue("Internet");
  expect(screen.getByLabelText("Nombre")).toHaveFocus();
});

it("edits a suggested budget once, keeps changes on rerender and resets after saving", async () => {
  const target = {...suggestion, existingBudget};
  const view = render(<PlanningForms {...props} preparedBudget={target} />);
  expect(limit().value).toBe("34");
  fireEvent.change(limit(), {target: {value: "42"}});
  view.rerender(<PlanningForms {...props} preparedBudget={{...target}} />);
  expect(limit().value).toBe("42");
  api.updateBudget.mockResolvedValueOnce({budget: existingBudget});
  props.onSaved.mockImplementationOnce(async () => view.rerender(<PlanningForms {...props} />));
  fireEvent.click(screen.getByRole("button", {name: "Guardar presupuesto"}));
  await waitFor(() => expect(props.onClose).toHaveBeenCalledTimes(1));
  expect(props.onSaved).toHaveBeenCalledOnce();
  expect(props.onSaved).toHaveBeenCalledWith("budget", 11, "Presupuesto actualizado.");
  expect(api.updateBudget).toHaveBeenCalledWith(11, {month, category: "3", limit: "42"});
  expect(api.updateBudget).toHaveBeenCalledTimes(1);
  view.rerender(<PlanningForms {...props} selectedMonth="2026-04" />);
  fireEvent.click(screen.getByRole("button", {name: "Nuevo presupuesto"}));
  expect(limit().value).toBe("");
  expect(screen.getByLabelText<HTMLInputElement>(/Mes/).value).toBe("2026-04");
});

it("keeps both drafts independent and never reopens a cancelled suggestion while the URL catches up", () => {
  const target = {...suggestion, existingBudget};
  const view = render(<PlanningForms {...props} preparedBudget={target} />);
  fireEvent.change(limit(), {target: {value: "60"}});
  const rule = {
    id: 8, name: "Compra", amount: 15, category: food, account: {id: 1}, kind: "expense", frequency: "monthly",
    day_of_month: 8, start_date: "2026-03-08", end_date: "", notes: "", active: true,
  } as RecurringRule;
  const request = {kind: "recurring", edit: rule} as const;
  view.rerender(<PlanningForms {...props} preparedBudget={target} request={request} />);
  const name = screen.getByRole<HTMLInputElement>("textbox", {name: /Nombre/});
  expect(document.activeElement).toBe(name);
  fireEvent.change(name, {target: {value: "Mi compra"}});
  view.rerender(<PlanningForms {...props} preparedBudget={{...target}} request={{...request, edit: {...rule, active: false}}} />);
  expect(name.value).toBe("Mi compra");
  expect(screen.queryByLabelText("Límite")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Editar presupuesto"}));
  expect(limit().value).toBe("60");
  expect(screen.queryByLabelText("Nombre")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Cancelar edición"}));
  expect(props.onClose).toHaveBeenCalledWith("budget");
  expect(screen.getByRole("button", {name: "Nuevo presupuesto"})).toHaveFocus();
  fireEvent.click(screen.getByRole("button", {name: "Editar recurrente"}));
  expect(screen.getByLabelText("Nombre")).toHaveValue("Mi compra");
  expect(screen.getByLabelText("Nombre")).toHaveFocus();
  expect(api.updateBudget).not.toHaveBeenCalled();
});

it("keeps a draft for the same reloaded budget and clears validation when editing another", async () => {
  const edit = {id: 5, month, category: food, limit: 26} as Budget;
  const editor = (budget: Budget) => <PlanningForms {...props} planning={{...planning, budgets: [budget]}}
    request={{kind: "budget", month, edit: budget}} />;
  const view = render(editor(edit));
  fireEvent.change(limit(), {target: {value: "12"}});
  api.updateBudget.mockRejectedValueOnce(new ApiError("Revisa los importes", 400, {limit: ["Límite insuficiente"]}));
  fireEvent.submit(limit().form!);
  await screen.findByText("Límite insuficiente");
  view.rerender(editor({...edit}));
  expect(limit()).toHaveValue("12");
  expect(limit()).toHaveAccessibleDescription("Límite insuficiente");
  view.rerender(editor({...edit, id: 8, limit: 90}));
  expect(limit()).toHaveValue("90");
  expect(limit()).toHaveAttribute("aria-invalid", "false");
  expect(screen.queryByText("Revisa los importes")).toBeNull();
});

it("retains a late validation error without scrolling or focusing an inactive budget form", async () => {
  let reject!: (reason: ApiError) => void;
  api.createBudget.mockReturnValueOnce(new Promise((_, fail) => {reject = fail;}));
  const page = (active: boolean) => <>
    <button>Destino</button>
    <div inert={!active}><PlanningForms {...props} preparedBudget={suggestion} /></div>
  </>;
  const {rerender} = render(page(true));
  const input = limit();
  const panel = input.closest<HTMLElement>(".planning-composers")!;
  const bounds = vi.spyOn(panel, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 100, 440, 300));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
  try {
    fireEvent.change(input, {target: {value: "12"}});
    fireEvent.submit(input.form!);
    rerender(page(false));
    const destination = screen.getByRole("button", {name: "Destino"});
    destination.focus();
    bounds.mockReturnValue(new DOMRect(0, 220, 440, 300));
    await act(async () => reject(new ApiError("Revisa los importes", 400, {limit: ["Límite insuficiente"]})));
    expect(scroll).not.toHaveBeenCalled();
    expect(destination).toHaveFocus();
    rerender(page(true));
    expect(screen.getByText("Límite insuficiente")).toBeVisible();
    expect(limit()).toHaveValue("12");
    expect(destination).toHaveFocus();
  } finally {
    scroll.mockRestore();
    bounds.mockRestore();
  }
});

it("focuses an invalid end date as soon as the error appears and keeps budget errors independent", async () => {
  render(<PlanningForms {...props} preparedBudget={suggestion} />);
  fireEvent.change(limit(), {target: {value: "12"}});
  api.createBudget.mockRejectedValueOnce(new ApiError("Revisa los importes", 400, {limit: ["Límite insuficiente"]}));
  const save = screen.getByRole("button", {name: "Guardar presupuesto"});
  save.focus();
  expect(save).toHaveFocus();
  fireEvent.click(save);
  await screen.findByText("Límite insuficiente");
  await waitFor(() => expect(document.activeElement).toBe(limit()));

  fireEvent.click(screen.getByRole("button", {name: "Nuevo recurrente"}));
  const start = screen.getByLabelText<HTMLInputElement>(/^Inicio/);
  const end = screen.getByLabelText<HTMLInputElement>(/^Fin/);
  fireEvent.change(start, {target: {value: "2026-03-15"}});
  fireEvent.change(end, {target: {value: "2026-03-14"}});
  start.focus();
  fireEvent.submit(end.form!);
  expect(screen.getByText(/La fecha de fin no puede/)).toBeTruthy();
  expect(document.activeElement).toBe(end);
  expect(end).toHaveAccessibleDescription(/La fecha de fin no puede/);
  expect(screen.queryByText("Límite insuficiente")).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Nuevo presupuesto"}));
  expect(screen.queryByText(/La fecha de fin no puede/)).toBeNull();
  expect(limit()).toHaveAccessibleDescription("Límite insuficiente");
  expect(api.createRecurringRule).not.toHaveBeenCalled();
  expect(screen.getByText("Límite insuficiente")).toBeTruthy();
  expect(limit().value).toBe("12");
});

it("keeps the opening month until closed and only carries edited budgets across reopening", () => {
  const view = render(<PlanningForms {...props} />);
  const open = () => fireEvent.click(screen.getByRole("button", {name: "Nuevo presupuesto"}));
  const close = () => fireEvent.click(screen.getByRole("button", {name: "Cerrar presupuesto"}));
  const formMonth = () => screen.getByLabelText<HTMLInputElement>("Mes").value;
  open();
  view.rerender(<PlanningForms {...props} selectedMonth="2026-04" />);
  expect(formMonth()).toBe(month);
  close();
  open();
  expect(formMonth()).toBe("2026-04");
  fireEvent.change(limit(), {target: {value: "91.30"}});
  close();
  view.rerender(<PlanningForms {...props} selectedMonth="2026-05" />);
  open();
  expect(formMonth()).toBe("2026-04");
  expect(limit().value).toBe("91.30");
  expect(api.createBudget).not.toHaveBeenCalled();
});

it("defaults both recurring dates to the plan's reference day, even for a different selected month", () => {
  const plan = {...planning, period: {...planning.period, as_of: "2026-08-17"}};
  render(<PlanningForms {...props} planning={plan} request={{kind: "recurring"}} />);
  expect(screen.getByLabelText("Inicio")).toHaveValue("2026-08-17");
  expect(screen.getByLabelText("Día")).toHaveValue(17);
});

it("keeps a historical rule's inactive references visible and unchanged when editing its name", async () => {
  const edit = {
    id: 17, name: "Cuota", amount: 40, kind: "expense", frequency: "monthly", day_of_month: 20,
    category: {...food, id: 7, display_name: "Cuotas", active: false},
    account: {id: 4, name: "Reserva", active: false},
    start_date: "2026-03-20", active: false,
  } as RecurringRule;
  api.updateRecurringRule.mockResolvedValueOnce({rule: edit});
  render(<PlanningForms {...props} request={{kind: "recurring", edit}} />);
  expect(screen.getByLabelText("Cuenta")).toHaveDisplayValue("Reserva (inactiva)");
  expect(screen.getByLabelText("Categoría")).toHaveDisplayValue("Cuotas (inactiva)");
  fireEvent.change(screen.getByLabelText("Nombre"), {target: {value: "Cuota de socio"}});
  fireEvent.click(screen.getByRole("button", {name: "Guardar recurrente"}));
  await waitFor(() => expect(api.updateRecurringRule).toHaveBeenCalledWith(17, expect.objectContaining({
    name: "Cuota de socio", account: "4", category: "7",
  })));
  expect(api.updateRecurringRule.mock.calls[0][1]).not.toHaveProperty("active");
});

it("requires a valid replacement before saving a budget for an inactive category", () => {
  const edit = {id: 18, month, category: {...food, id: 9, active: false}, limit: 34} as Budget;
  render(<PlanningForms {...props} planning={{...planning, budgets: [edit]}} request={{kind: "budget", month, edit}} />);
  const field = screen.getByLabelText("Categoría");
  expect(field).toHaveDisplayValue("Comida (inactiva). Elige otra categoría.");
  expect(field).toBeInvalid();
  fireEvent.click(screen.getByRole("button", {name: "Guardar presupuesto"}));
  expect(api.updateBudget).not.toHaveBeenCalled();
});

it("edits a paused rule without reactivating it and clears the category when its type changes", async () => {
  const income = {...food, id: 8, display_name: "Nómina", kind: "income"};
  const account = {id: 4, name: "Banco", active: true};
  const plan = {...planning, categories: [food, income], accounts: [account]} as unknown as PlanningPayload;
  const edit = {
    id: 15, name: "Cuota", amount: 40, category: food, account, kind: "expense", frequency: "yearly",
    day_of_month: 20, start_date: "2026-03-20", end_date: "", notes: "Anual", active: false,
  } as RecurringRule;
  api.updateRecurringRule.mockResolvedValueOnce({rule: edit});
  render(<PlanningForms {...props} planning={plan} request={{kind: "recurring", edit}} />);
  expect(screen.getByLabelText("Nombre")).toHaveFocus();
  expect(screen.getByLabelText("Categoría")).toHaveValue("3");
  fireEvent.change(screen.getByLabelText("Tipo"), {target: {value: "income"}});
  expect(screen.getByLabelText("Categoría")).toHaveValue("");
  expect(screen.queryByRole("option", {name: "Comida"})).toBeNull();
  fireEvent.change(screen.getByLabelText("Categoría"), {target: {value: "8"}});
  fireEvent.change(screen.getByLabelText("Importe"), {target: {value: "12.30"}});
  fireEvent.click(screen.getByRole("button", {name: "Guardar recurrente"}));
  await waitFor(() => expect(props.onClose).toHaveBeenCalledWith("recurring"));
  expect(api.updateRecurringRule).toHaveBeenCalledWith(15, {
    name: "Cuota", amount: "12.30", category: "8", account: "4", kind: "income", frequency: "yearly",
    day_of_month: "20", start_date: "2026-03-20", end_date: "", notes: "Anual",
  });
  expect(api.createRecurringRule).not.toHaveBeenCalled();
});
