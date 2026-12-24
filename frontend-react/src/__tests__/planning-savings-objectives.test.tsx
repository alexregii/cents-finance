import {act, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {useState} from "react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {setPrivacyMode} from "../format";
import {ApiError} from "../shared/api/client";
import type {PlanningPayload, SavingsObjective, SavingsObjectiveSummary} from "../shared/model/planning";
import {PlanningSavingsObjectives} from "../features/planning/PlanningSavingsObjectives";
import type {SavingsObjectiveMutation} from "../features/planning/api";

const apiMock = vi.hoisted(() => ({
  createSavingsObjective: vi.fn(),
  updateSavingsObjective: vi.fn(),
  updateSavingsObjectiveAllocation: vi.fn(),
}));
vi.mock("../features/planning/api", () => ({planningApi: apiMock}));

const objective: SavingsObjective = {
  id: 9,
  name: "Estudios",
  target_amount: 1200,
  target_date: "2027-06-01",
  priority: 1,
  assigned_amount: 250,
  remaining_amount: 950,
  archived: false,
  achieved: false,
  revision: 0,
  recurring_rule_id: null,
  annual_reserve: null,
};

const summary: SavingsObjectiveSummary = {
  ledger_balance: 1000,
  eligible_balance: 1000,
  assigned_total: 250,
  free_to_assign: 750,
  overallocated: false,
  overallocated_by: 0,
  confirmation_token: "a".repeat(64),
};

const mutation: SavingsObjectiveMutation = {ok: true, objective, summary};

const props = () => ({
  objectives: {items: [objective], summary},
  rules: [],
  refreshPlan: vi.fn().mockResolvedValue(undefined),
  setError: vi.fn(),
  setStatus: vi.fn(),
});

function openObjective(row = screen.getByRole("listitem")) {
  fireEvent.click(within(row).getByRole("button", {name: /Gestionar meta/}));
  return row;
}

describe("PlanningSavingsObjectives", () => {
  beforeEach(() => {
    apiMock.createSavingsObjective.mockReset().mockResolvedValue({...mutation, created: true});
    apiMock.updateSavingsObjective.mockReset().mockResolvedValue(mutation);
    apiMock.updateSavingsObjectiveAllocation.mockReset().mockResolvedValue(mutation);
  });

  it("reopens the creation dialog from a link with keyboard focus and the previous goal draft", async () => {
    const config = props();
    const view = render(<PlanningSavingsObjectives {...config} routeKey="/?tab=planning" />);
    const trigger = screen.getByRole("button", {name: "Añadir meta"});
    fireEvent.click(trigger);
    const name = screen.getByLabelText("Nombre de la meta");
    expect(name).toHaveFocus();
    fireEvent.change(name, {target: {value: "Reserva"}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar creación de meta"}));
    await waitFor(() => expect(name).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
    view.rerender(<PlanningSavingsObjectives {...config} routeKey="/?tab=planning#planning-objective-create" />);
    const field = await screen.findByRole("textbox", {name: "Nombre de la meta"});
    expect(field).toHaveValue("Reserva");
    expect(field).toHaveFocus();
    expect(view.container.querySelector('[data-unsaved-draft="planning"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Restablecer"}));
    expect(view.container.querySelector("[data-unsaved-draft]")).toBeNull();
    expect(field).toHaveValue("");
    expect(apiMock.createSavingsObjective).not.toHaveBeenCalled();
  });

  it("mounts allocation controls on demand and keeps a draft after closing the dialog", () => {
    render(<PlanningSavingsObjectives {...props()} />);
    const row = screen.getByRole("listitem");
    const toggle = within(row).getByRole("button", {name: "Gestionar meta Estudios"});
    expect(toggle).toHaveAttribute("aria-haspopup", "dialog");
    expect(within(row).queryByRole("dialog")).toBeNull();
    expect(toggle).toHaveTextContent("1200,00");
    expect(toggle).toHaveAccessibleDescription(/En curso\. Objetivo.*1200,00/);
    expect(row.querySelector("form")).toBeNull();
    fireEvent.click(toggle);
    expect(within(row).getByRole("dialog", {name: "Gestionar meta Estudios"})).toBeVisible();
    expect(within(row).getByLabelText("Importe asignado")).toHaveFocus();
    fireEvent.change(within(row).getByLabelText("Importe asignado"), {target: {value: "112.75"}});
    fireEvent.click(within(row).getByRole("button", {name: "Cerrar meta"}));
    expect(toggle).toHaveFocus();
    expect(row.querySelector("form")).toBeNull();
    openObjective(row);
    expect(within(row).getByLabelText("Importe asignado")).toHaveValue("112.75");
    expect(row).toHaveAttribute("data-unsaved-draft", "planning");
    fireEvent.click(within(row).getByRole("button", {name: "Restablecer"}));
    expect(row).not.toHaveAttribute("data-unsaved-draft");
    expect(apiMock.updateSavingsObjectiveAllocation).not.toHaveBeenCalled();
  });

  it("clears the update blocker when a saved amount has only changed format", async () => {
    render(<PlanningSavingsObjectives {...props()} />);
    const row = openObjective();
    const amount = within(row).getByLabelText("Importe asignado");
    expect(amount).toHaveValue("250.00");
    fireEvent.change(amount, {target: {value: "250"}});
    expect(row).toHaveAttribute("data-unsaved-draft", "planning");
    fireEvent.click(within(row).getByRole("button", {name: "Guardar asignación"}));
    await waitFor(() => expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenCalledOnce());
    await waitFor(() => expect(row).not.toHaveAttribute("data-unsaved-draft"));
    expect(amount).toHaveValue("250.00");
  });

  it("keeps the active assignment and draft when the next refresh reorders the goals", () => {
    const config = props();
    const items = Array.from({length: 10}, (_, id) => ({...objective, id, name: `Meta ${id}`}));
    const view = render(<PlanningSavingsObjectives {...config} objectives={{items, summary}} />);
    expect(screen.getAllByRole("listitem")).toHaveLength(4);
    const trigger = screen.getByRole("button", {name: "Gestionar meta Meta 3"});
    fireEvent.click(trigger);
    const amount = screen.getByLabelText("Importe asignado");
    fireEvent.change(amount, {target: {value: "191"}});
    view.rerender(<PlanningSavingsObjectives {...config} objectives={{items: [...items].reverse(), summary}} />);
    expect(screen.getByLabelText("Importe asignado")).toHaveValue("191");
    expect(screen.getAllByRole("listitem")).toHaveLength(5);
    fireEvent.click(screen.getByRole("button", {name: "Cerrar meta"}));
    expect(trigger).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Ver 4 más"}));
    expect(screen.getByRole("button", {name: "Gestionar meta Meta 5"})).toHaveFocus();
    expect(screen.getAllByRole("listitem")).toHaveLength(9);
    fireEvent.click(screen.getByRole("button", {name: "Ver 1 más"}));
    expect(screen.getByRole("button", {name: "Gestionar meta Meta 0"})).toHaveFocus();
    expect(screen.getAllByRole("listitem")).toHaveLength(10);
    fireEvent.click(trigger);
    expect(screen.getByLabelText("Importe asignado")).toHaveValue("191");
  });

  it("keeps overallocation and the full account breakdown visible together", () => {
    const overallocated = {...summary, overallocated: true, overallocated_by: 75};
    render(<PlanningSavingsObjectives {...props()} objectives={{items: [objective], summary: overallocated}} />);
    expect(screen.getByRole("alert")).toHaveTextContent(/superan el saldo asignable en 75,00/);
    const totals = screen.getByLabelText("Asignación del saldo contable");
    expect(totals).toBeVisible();
    expect(within(totals).getByText("Saldo contable registrado")).toBeVisible();
    expect(within(totals).getByText("Asignado a metas activas")).toBeVisible();
    expect(within(totals).getByText("Libre para asignar")).toBeVisible();
  });

  it("shows the goal and its accounting limits", () => {
    render(<PlanningSavingsObjectives {...props()} />);
    const row = openObjective();
    expect(within(row).getByRole("heading", {name: "Estudios"})).toBeInTheDocument();
    expect(row).toHaveTextContent("Objetivo");
    expect(row).toHaveTextContent("Asignado");
    expect(row).toHaveTextContent("Falta");
    expect(row).toHaveTextContent("01/06/2027");
    expect(row).toHaveTextContent("Alta");
  });

  it("reuses the create key and keeps the draft after an offline failure", async () => {
    const createView = props();
    apiMock.createSavingsObjective.mockRejectedValueOnce(new TypeError("offline"))
      .mockResolvedValueOnce({...mutation, created: true});
    render(<PlanningSavingsObjectives {...createView} />);
    fireEvent.click(screen.getByText("Añadir meta"));
    fireEvent.change(screen.getByLabelText("Nombre de la meta"), {target: {value: "Fondo de emergencia"}});
    fireEvent.change(screen.getByLabelText("Importe objetivo"), {target: {value: "2500.00"}});
    fireEvent.change(screen.getByLabelText("Fecha objetivo"), {target: {value: "2027-12-01"}});
    const submit = screen.getByRole("button", {name: "Crear meta"});
    fireEvent.click(submit);
    await waitFor(() => expect(apiMock.createSavingsObjective).toHaveBeenCalledOnce());
    const firstRequest = apiMock.createSavingsObjective.mock.calls[0][0];
    await waitFor(() => expect(createView.setError).toHaveBeenCalledWith("offline"));
    expect(screen.getByLabelText("Nombre de la meta")).toHaveValue("Fondo de emergencia");
    fireEvent.click(submit);
    await waitFor(() => expect(apiMock.createSavingsObjective).toHaveBeenCalledTimes(2));
    expect(apiMock.createSavingsObjective.mock.calls[1][0]).toEqual(firstRequest);
    await waitFor(() => expect(screen.getByLabelText("Importe asignado")).toHaveFocus());
    expect(screen.queryByRole("dialog", {name: "Añadir meta"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar meta"}));
    fireEvent.click(screen.getByRole("button", {name: "Añadir meta"}));
    expect(screen.getByLabelText("Nombre de la meta")).toHaveValue("");
  });

  it("retains unsaved details while allocating and discards them on cancel", async () => {
    const detailsView = props();
    function DirtyDetailsHarness() {
      const [current, setCurrent] = useState(objective);
      const refreshPlan = async () => setCurrent((value) => ({...value, assigned_amount: 300, remaining_amount: 900, revision: 1}));
      return <PlanningSavingsObjectives {...detailsView} objectives={{...detailsView.objectives, items: [current]}} refreshPlan={refreshPlan} />;
    }
    render(<DirtyDetailsHarness />);
    const row = openObjective();
    const editButton = within(row).getByRole("button", {name: "Editar detalles"});
    fireEvent.click(editButton);
    const detailsForm = row.querySelector("form#planning-objective-edit-9");
    expect(detailsForm).toBeInTheDocument();
    expect(editButton).not.toBeInTheDocument();
    expect(within(detailsForm as HTMLElement).getByLabelText("Nombre de la meta")).toHaveFocus();
    fireEvent.change(within(detailsForm as HTMLElement).getByLabelText("Nombre de la meta"), {target: {value: "Borrador sin guardar"}});
    fireEvent.change(within(row).getByLabelText("Importe asignado"), {target: {value: "300.00"}});
    fireEvent.click(within(row).getByRole("button", {name: "Guardar asignación"}));
    const cancel = within(row).getByRole("button", {name: "Cancelar edición"});
    await waitFor(() => expect(cancel).toBeEnabled());
    expect(within(row).getByLabelText("Importe asignado")).toHaveValue("300.00");
    expect(within(detailsForm as HTMLElement).getByLabelText("Nombre de la meta")).toHaveValue("Borrador sin guardar");
    expect(detailsForm).toBeInTheDocument();
    fireEvent.click(cancel);
    expect(within(row).queryByRole("textbox", {name: "Nombre de la meta"})).not.toBeInTheDocument();
    expect(within(row).getByRole("button", {name: "Editar detalles"})).not.toHaveAttribute("aria-controls");
    fireEvent.click(within(row).getByRole("button", {name: "Editar detalles"}));
    expect(within(row).getByLabelText("Nombre de la meta")).toHaveValue("Estudios");
  });

  it("saves edited details only on submit", async () => {
    render(<PlanningSavingsObjectives {...props()} />);
    const row = openObjective();
    fireEvent.click(within(row).getByRole("button", {name: "Editar detalles"}));
    fireEvent.change(within(row).getByLabelText("Nombre de la meta"), {target: {value: "Estudios avanzados"}});
    fireEvent.click(within(row).getByRole("button", {name: "Guardar detalles"}));
    await waitFor(() => expect(apiMock.updateSavingsObjective).toHaveBeenCalledWith(9, expect.objectContaining({name: "Estudios avanzados"})));
    await waitFor(() => expect(within(row).queryByLabelText("Nombre de la meta")).not.toBeInTheDocument());
    expect(within(row).getByRole("button", {name: "Editar detalles"})).toBeVisible();
    expect(within(row).queryByLabelText("Nombre de la meta")).toBeNull();
  });

  it("retries the read alone after a committed edit when refreshing the plan fails", async () => {
    const config = props();
    const updated = {...objective, name: "Universidad", revision: 1};
    apiMock.updateSavingsObjective.mockResolvedValueOnce({...mutation, objective: updated});
    config.refreshPlan.mockRejectedValueOnce(new Error("Sin conexión"));
    const view = render(<PlanningSavingsObjectives {...config} />);
    const row = openObjective();
    fireEvent.click(within(row).getByRole("button", {name: "Editar detalles"}));
    fireEvent.change(within(row).getByLabelText("Nombre de la meta"), {target: {value: updated.name}});
    fireEvent.click(within(row).getByRole("button", {name: "Guardar detalles"}));
    await waitFor(() => expect(config.setError).toHaveBeenCalledTimes(2));
    expect(config.setError).toHaveBeenLastCalledWith(expect.stringMatching(/meta se guardó/i));
    expect(screen.queryByRole("button", {name: "Guardar detalles"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Actualizar metas"}));
    await waitFor(() => expect(config.refreshPlan).toHaveBeenCalledTimes(2));
    view.rerender(<PlanningSavingsObjectives {...config} objectives={{items: [updated], summary}} />);
    expect(screen.queryByRole("button", {name: "Actualizar metas"})).toBeNull();
    expect(screen.getByRole("button", {name: /Gestionar meta Universidad/})).toBeEnabled();
    expect(apiMock.updateSavingsObjective).toHaveBeenCalledOnce();
  });

  it("preserves the assigned amount draft when saving details", async () => {
    const allocView = props();
    function DirtyAllocHarness() {
      const [current, setCurrent] = useState(objective);
      const refreshPlan = async () => setCurrent((value) => ({...value, name: "Estudios actualizados", revision: 1}));
      return <PlanningSavingsObjectives {...allocView} objectives={{...allocView.objectives, items: [current]}} refreshPlan={refreshPlan} />;
    }
    render(<DirtyAllocHarness />);
    const row = openObjective();
    fireEvent.change(within(row).getByLabelText("Importe asignado"), {target: {value: "300.00"}});
    fireEvent.click(within(row).getByRole("button", {name: "Editar detalles"}));
    fireEvent.change(within(row).getByLabelText("Nombre de la meta"), {target: {value: "Estudios avanzados"}});
    fireEvent.click(within(row).getByRole("button", {name: "Guardar detalles"}));
    await waitFor(() => expect(within(row).getByRole("heading", {name: "Estudios actualizados"})).toBeInTheDocument());
    expect(within(row).getByLabelText("Importe asignado")).toHaveValue("300.00");
  });

  it("requires a new confirmation after the allocation snapshot changes", async () => {
    const refreshedSummary = {...summary, eligible_balance: 900, confirmation_token: "b".repeat(64)};
    apiMock.updateSavingsObjectiveAllocation.mockRejectedValueOnce(new ApiError(
      "La asignación supera el saldo disponible para asignar.",
      409,
      undefined,
      "over_allocation_confirmation_required",
      {summary: {...summary, assigned_total: 1100, overallocated: true, overallocated_by: 100}},
    )).mockRejectedValueOnce(new ApiError(
      "El saldo o las metas cambiaron; revisa el resumen actualizado antes de confirmar.",
      409,
      undefined,
      "allocation_snapshot_changed",
      {summary: {...refreshedSummary, assigned_total: 1100, overallocated: true, overallocated_by: 200}},
    )).mockResolvedValueOnce(mutation);
    render(<PlanningSavingsObjectives {...props()} />);
    const row = openObjective();
    fireEvent.change(within(row).getByLabelText("Importe asignado"), {target: {value: "1100.00"}});
    fireEvent.click(within(row).getByRole("button", {name: "Guardar asignación"}));
    await screen.findByRole("alert");
    fireEvent.click(within(row).getByRole("button", {name: "Confirmar asignación"}));
    await waitFor(() => expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenCalledTimes(2));
    expect(apiMock.updateSavingsObjectiveAllocation.mock.calls[1][1]).toMatchObject({confirm_overallocation: true, confirmed_snapshot: "a".repeat(64)});
    await waitFor(() => expect(within(row).getByText(/El exceso es de/i)).toBeInTheDocument());
    fireEvent.click(within(row).getByRole("button", {name: "Confirmar asignación"}));
    await waitFor(() => expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenCalledTimes(3));
    expect(apiMock.updateSavingsObjectiveAllocation.mock.calls[2][1]).toMatchObject({confirm_overallocation: true, confirmed_snapshot: "b".repeat(64)});
    await waitFor(() => expect(within(row).queryByRole("button", {name: "Confirmar asignación"})).not.toBeInTheDocument());
  });

  it("resets only the fields changed by the server and drops an outdated confirmation", async () => {
    const view = props();
    const renderPlan = (item: SavingsObjective) => (
      <PlanningSavingsObjectives {...view} objectives={{...view.objectives, items: [item]}} />
    );
    const {rerender} = render(renderPlan(objective));
    const row = within(openObjective());
    fireEvent.click(row.getByRole("button", {name: "Editar detalles"}));
    fireEvent.change(row.getByLabelText("Nombre de la meta"), {target: {value: "Borrador"}});
    fireEvent.change(row.getByLabelText("Importe asignado"), {target: {value: "1100.00"}});
    apiMock.updateSavingsObjectiveAllocation.mockRejectedValueOnce(new ApiError(
      "Revisa la asignación.", 409, undefined, "over_allocation_confirmation_required",
      {summary: {...summary, assigned_total: 1100, overallocated: true, overallocated_by: 100}},
    ));
    fireEvent.click(row.getByRole("button", {name: "Guardar asignación"}));
    await row.findByRole("alert");

    rerender(renderPlan({...objective, revision: 1}));
    expect(row.queryByRole("alert")).not.toBeInTheDocument();
    expect(row.getByLabelText("Nombre de la meta")).toHaveValue("Borrador");
    expect(row.getByLabelText("Importe asignado")).toHaveValue("1100.00");

    const updated = {...objective, assigned_amount: 400, revision: 2};
    rerender(renderPlan(updated));
    expect(row.getByLabelText("Importe asignado")).toHaveValue("400.00");
    expect(row.getByLabelText("Nombre de la meta")).toHaveValue("Borrador");
    fireEvent.change(row.getByLabelText("Importe asignado"), {target: {value: "600.00"}});

    rerender(renderPlan({...updated, priority: 3, revision: 3}));
    expect(row.queryByLabelText("Nombre de la meta")).not.toBeInTheDocument();
    expect(row.getByLabelText("Importe asignado")).toHaveValue("600.00");
    fireEvent.click(row.getByRole("button", {name: "Editar detalles"}));
    expect(row.getByLabelText("Prioridad")).toHaveValue("3");
  });

  it("does not confirm a prior amount or revive a confirmation for an older revision", async () => {
    const view = props();
    const conflict = new ApiError("Revisa la asignación.", 409, undefined, "over_allocation_confirmation_required", {
      summary: {...summary, assigned_total: 1100, overallocated: true, overallocated_by: 100},
    });
    let reject!: (reason: ApiError) => void;
    apiMock.updateSavingsObjectiveAllocation.mockRejectedValueOnce(conflict)
      .mockImplementationOnce(() => new Promise((_, fail) => {reject = fail;}));
    const {rerender} = render(<PlanningSavingsObjectives {...view} />);
    const amount = within(openObjective()).getByLabelText("Importe asignado");
    fireEvent.change(amount, {target: {value: "1100.00"}});
    fireEvent.click(screen.getByRole("button", {name: "Guardar asignación"}));
    await screen.findByRole("button", {name: "Confirmar asignación"});
    fireEvent.change(amount, {target: {value: "1200.00"}});
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Guardar asignación"}));
    expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenLastCalledWith(9, {expected_revision: 0, assigned_amount: "1200.00"});
    rerender(<PlanningSavingsObjectives {...view} objectives={{items: [{...objective, revision: 1}], summary}} />);
    await act(async () => reject(conflict));
    expect(amount).toHaveValue("1200.00");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenCalledTimes(2);
  });

  it("sends only editable fields for a linked reserve and preserves its amount draft", async () => {
    const linked = {...objective, recurring_rule_id: 17};
    render(<PlanningSavingsObjectives {...props()} objectives={{items: [linked], summary}} />);
    fireEvent.change(within(openObjective()).getByLabelText("Importe asignado"), {target: {value: "360.50"}});
    fireEvent.click(screen.getByRole("button", {name: "Editar detalles"}));
    const form = document.getElementById("planning-objective-edit-9")!;
    fireEvent.change(within(form).getByLabelText("Nombre de la meta"), {target: {value: "  Seguro del coche  "}});
    fireEvent.change(within(form).getByLabelText("Prioridad"), {target: {value: "2"}});
    fireEvent.submit(form);
    await waitFor(() => expect(form).not.toBeInTheDocument());
    expect(apiMock.updateSavingsObjective).toHaveBeenCalledWith(9, {expected_revision: 0, name: "Seguro del coche", priority: 2});
    expect(screen.getByLabelText("Importe asignado")).toHaveValue("360.50");
  });

  it("does not steal focus after another annual reserve request", async () => {
    const ruleOne = {id: 41, name: "Seguro A", kind: "expense", amount: 500, start_date: "2026-06-01", frequency: "yearly", active: true, day_of_month: 1, account: {id: 1, name: "Cuenta"}} as PlanningPayload["rules"][number];
    const ruleTwo = {...ruleOne, id: 42, name: "Seguro B"};
    const objectiveOne: SavingsObjective = {...objective, id: 41, name: ruleOne.name, recurring_rule_id: ruleOne.id, annual_reserve: {
      rule_id: ruleOne.id, rule_name: ruleOne.name, status: "active", due_date: "2027-10-01", months_remaining: 12, remaining_amount: 500, monthly_amount: 41.67,
    }};
    const objectiveTwo: SavingsObjective = {...objective, id: 42, name: ruleTwo.name, recurring_rule_id: ruleTwo.id, annual_reserve: {
      rule_id: ruleTwo.id, rule_name: ruleTwo.name, status: "active", due_date: "2027-10-01", months_remaining: 12, remaining_amount: 500, monthly_amount: 41.67,
    }};
    let resolveSecond: ((result: SavingsObjectiveMutation) => void) | undefined;
    apiMock.createSavingsObjective
      .mockResolvedValueOnce({...mutation, objective: objectiveOne, created: true})
      .mockImplementationOnce(() => new Promise<SavingsObjectiveMutation>((resolve) => {resolveSecond = resolve;}));
    function NewerActionHarness() {
      const [items, setItems] = useState<SavingsObjective[]>([]);
      const refreshPlan = async () => setItems((current) => [...current, current.length ? objectiveTwo : objectiveOne]);
      return <PlanningSavingsObjectives {...props()} rules={[ruleOne, ruleTwo]} objectives={{...props().objectives, items}} refreshPlan={refreshPlan} />;
    }
    render(<NewerActionHarness />);
    fireEvent.click(screen.getAllByRole("button", {name: "Preparar reserva anual"})[0]);
    await screen.findByRole("heading", {name: "Seguro A"});
    fireEvent.click(await screen.findByRole("button", {name: "Cerrar meta"}));
    await waitFor(() => expect(screen.getByRole("button", {name: "Preparar reserva anual"})).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.click(screen.getByRole("button", {name: "Preparar reserva anual"}));
    await waitFor(() => expect(resolveSecond).toBeDefined());
    const userChoice = screen.getByText("Añadir meta");
    act(() => userChoice.focus());
    await act(async () => resolveSecond?.({...mutation, objective: objectiveTwo, created: true}));
    await screen.findByRole("heading", {name: "Seguro B"});
    expect(userChoice).toHaveFocus();
  });

  const routeRule = {id: 41, name: "Seguro A", kind: "expense", amount: 500, start_date: "2026-06-01", frequency: "yearly", active: true, day_of_month: 1, account: {id: 1, name: "Cuenta"}} as PlanningPayload["rules"][number];
  const reserveObjective: SavingsObjective = {...objective, id: 41, name: routeRule.name, recurring_rule_id: routeRule.id, annual_reserve: {
    rule_id: routeRule.id, rule_name: routeRule.name, status: "active", due_date: "2027-10-01", months_remaining: 12, remaining_amount: 500, monthly_amount: 41.67,
  }};

  it("masks an open annual reserve when privacy changes without a new plan", () => {
    const config = {...props(), objectives: {items: [reserveObjective], summary}};
    const view = render(<PlanningSavingsObjectives {...config} />);
    const row = openObjective();
    expect(row).toHaveTextContent(/Ahorro sugerido de 41,67/);
    setPrivacyMode(true);
    try {
      view.rerender(<PlanningSavingsObjectives {...config} />);
      expect(row).not.toHaveTextContent(/41,67|500,00|1200,00|250,00|950,00/);
      expect(row).toHaveTextContent(/Ahorro sugerido de •••• €/);
      expect(within(row).queryByLabelText(/Importe:/)).not.toBeInTheDocument();
    } finally {
      setPrivacyMode(false);
    }
    view.rerender(<PlanningSavingsObjectives {...config} />);
    expect(row).toHaveTextContent(/Ahorro sugerido de 41,67/);
  });

  it("ignores late reserve responses after a route switch", async () => {
    let resolveRouteCreate: ((result: SavingsObjectiveMutation) => void) | undefined;
    let updateContext: ((value: {routeKey: string; isActive: boolean}) => void) | undefined;
    apiMock.createSavingsObjective.mockImplementationOnce(() => new Promise<SavingsObjectiveMutation>((resolve) => {resolveRouteCreate = resolve;}));
    function RouteSwitchHarness() {
      const [items, setItems] = useState<SavingsObjective[]>([]);
      const [context, setContext] = useState({routeKey: "planning", isActive: true});
      updateContext = setContext;
      const refreshPlan = async () => setItems([reserveObjective]);
      return <PlanningSavingsObjectives {...props()} routeKey={context.routeKey} isActive={context.isActive} rules={[routeRule]} objectives={{...props().objectives, items}} refreshPlan={refreshPlan} />;
    }
    render(<RouteSwitchHarness />);
    const prepareButton = screen.getByRole("button", {name: "Preparar reserva anual"});
    prepareButton.focus();
    fireEvent.click(prepareButton);
    await waitFor(() => expect(resolveRouteCreate).toBeDefined());
    act(() => updateContext?.({routeKey: "statistics", isActive: false}));
    act(() => updateContext?.({routeKey: "planning", isActive: true}));
    await act(async () => {
      resolveRouteCreate?.({...mutation, objective: reserveObjective, created: true});
    });
    await screen.findByRole("heading", {name: "Seguro A"});
    expect(screen.getByRole("button", {name: "Gestionar meta Seguro A"})).toHaveAttribute("aria-haspopup", "dialog");
    expect(screen.queryByRole("dialog", {name: "Gestionar meta Seguro A"})).toBeNull();
    expect(screen.queryByLabelText("Importe asignado")).not.toBeInTheDocument();
  });

  it.each(["allocation", "details"] as const)("keeps focus after a later %s mutation", async (action) => {
    const otherObjective: SavingsObjective = {...objective, id: 8, name: "Otra meta"};
    let resolveCreate: ((result: SavingsObjectiveMutation) => void) | undefined;
    let refreshCount = 0;
    apiMock.createSavingsObjective.mockImplementationOnce(() => new Promise<SavingsObjectiveMutation>((resolve) => {resolveCreate = resolve;}));
    apiMock.updateSavingsObjectiveAllocation.mockResolvedValueOnce(mutation);
    apiMock.updateSavingsObjective.mockResolvedValueOnce(mutation);
    const base = props();
    function MutationHarness() {
      const [items, setItems] = useState([otherObjective]);
      const refreshPlan = async () => {
        refreshCount += 1;
        if (refreshCount === 2) act(() => setItems([otherObjective, reserveObjective]));
      };
      return <PlanningSavingsObjectives {...base} rules={[routeRule]} objectives={{...base.objectives, items}} refreshPlan={refreshPlan} />;
    }
    render(<MutationHarness />);
    fireEvent.click(screen.getByRole("button", {name: "Preparar reserva anual"}));
    await waitFor(() => expect(resolveCreate).toBeDefined());
    const focusin = vi.fn();
    const otherRow = document.querySelector<HTMLElement>('[data-objective-id="8"]');
    expect(otherRow).not.toBeNull();
    openObjective(otherRow!);
    try {
      if (action === "allocation") {
        fireEvent.change(within(otherRow as HTMLElement).getByLabelText("Importe asignado"), {target: {value: "300.00"}});
        fireEvent.click(within(otherRow as HTMLElement).getByRole("button", {name: "Guardar asignación"}));
        await waitFor(() => expect(apiMock.updateSavingsObjectiveAllocation).toHaveBeenCalledOnce());
      } else {
        fireEvent.click(within(otherRow as HTMLElement).getByRole("button", {name: "Editar detalles"}));
        fireEvent.change(within(otherRow as HTMLElement).getByLabelText("Nombre de la meta"), {target: {value: "Otra meta actualizada"}});
        fireEvent.click(within(otherRow as HTMLElement).getByRole("button", {name: "Guardar detalles"}));
        await waitFor(() => expect(apiMock.updateSavingsObjective).toHaveBeenCalledOnce());
      }
      // The request may resolve before React removes the disabled details form.
      // Compare focus only after the later mutation has committed its UI.
      await waitFor(() => {
        expect(within(otherRow!).getByRole("button", {name: "Editar detalles"})).toBeEnabled();
        expect(within(otherRow!).getByLabelText("Importe asignado")).toBeEnabled();
      });
      const currentFocus = document.activeElement;
      expect(screen.getByRole("dialog", {name: "Gestionar meta Otra meta"}).contains(currentFocus)).toBe(true);
      document.addEventListener("focusin", focusin, true);
      await act(async () => {
        resolveCreate?.({...mutation, objective: reserveObjective, created: true});
        await Promise.resolve();
      });
      const reserve = await screen.findByRole("button", {name: "Gestionar meta Seguro A"});
      expect(reserve).toHaveAttribute("aria-haspopup", "dialog");
      expect(screen.queryByRole("dialog", {name: "Gestionar meta Seguro A"})).toBeNull();
      expect(reserve).not.toHaveFocus();
      expect(currentFocus).toHaveFocus();
      expect(focusin).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener("focusin", focusin, true);
    }
  });

  it("requires another archive decision when the reserved amount changes", () => {
    const view = props();
    const {rerender} = render(<PlanningSavingsObjectives {...view} />);
    fireEvent.click(within(openObjective()).getByRole("button", {name: "Archivar meta"}));
    expect(screen.getByRole("button", {name: "Confirmar archivo"})).toBeInTheDocument();
    const updated = {...objective, assigned_amount: 550, revision: 1};
    rerender(<PlanningSavingsObjectives {...view} objectives={{items: [updated], summary}} />);
    expect(screen.queryByRole("button", {name: "Confirmar archivo"})).toBeNull();
    expect(screen.getByRole("button", {name: "Archivar meta"})).toBeEnabled();
    expect(apiMock.updateSavingsObjective).not.toHaveBeenCalled();
  });

  it("moves focus to reactivate after archiving from the keyboard", async () => {
    const archiveView = props();
    function ArchiveHarness() {
      const [archived, setArchived] = useState(false);
      const refreshPlan = async () => setArchived(true);
      return <PlanningSavingsObjectives
        {...archiveView}
        objectives={{...archiveView.objectives, items: [{...objective, archived, revision: archived ? 1 : 0}]}}
        refreshPlan={refreshPlan}
      />;
    }
    apiMock.updateSavingsObjective.mockResolvedValue({...mutation, objective: {...objective, archived: true, revision: 1}});
    render(<ArchiveHarness />);
    const row = openObjective();
    fireEvent.click(within(row).getByRole("button", {name: "Archivar meta"}));
    expect(within(row).getByText(/libera.*de la reserva activa/i)).toBeInTheDocument();
    expect(apiMock.updateSavingsObjective).not.toHaveBeenCalled();
    const confirmation = within(row).getByRole("button", {name: "Confirmar archivo"});
    confirmation.focus();
    fireEvent.click(confirmation);
    await waitFor(() => expect(apiMock.updateSavingsObjective).toHaveBeenCalledWith(9, {expected_revision: 0, archived: true}));
    await waitFor(() => expect(within(row).getByRole("button", {name: "Reactivar meta"})).toHaveFocus());
  });

  it("reactivates an archived objective with its revision", async () => {
    function ReactivateHarness() {
      const [current, setCurrent] = useState({...objective, archived: true, revision: 1});
      const refreshPlan = async () => setCurrent({...current, archived: false, revision: 2});
      return <PlanningSavingsObjectives {...props()} objectives={{...props().objectives, items: [current]}} refreshPlan={refreshPlan} />;
    }
    apiMock.updateSavingsObjective.mockResolvedValue({...mutation, objective: {...objective, archived: false, revision: 2}});
    render(<ReactivateHarness />);
    const row = openObjective();
    fireEvent.click(within(row).getByRole("button", {name: "Reactivar meta"}));
    await waitFor(() => expect(apiMock.updateSavingsObjective).toHaveBeenCalledWith(9, {expected_revision: 1, archived: false}));
    await waitFor(() => expect(within(row).getByRole("button", {name: "Archivar meta"})).toBeInTheDocument());
    expect(within(row).getByText("En curso")).toBeInTheDocument();
  });

  it("respects focus changes while archiving", async () => {
    const nonStealView = props();
    let resolveUpdate: ((value: typeof mutation) => void) | undefined;
    apiMock.updateSavingsObjective.mockReturnValue(new Promise((resolve) => {resolveUpdate = resolve;}));
    function NonStealHarness() {
      const [archived, setArchived] = useState(false);
      const refreshPlan = async () => setArchived(true);
      return <PlanningSavingsObjectives
        {...nonStealView}
        objectives={{...nonStealView.objectives, items: [{...objective, archived, revision: archived ? 1 : 0}]}}
        refreshPlan={refreshPlan}
      />;
    }
    render(<NonStealHarness />);
    const row = openObjective();
    fireEvent.click(within(row).getByRole("button", {name: "Archivar meta"}));
    const archiveConfirm = within(row).getByRole("button", {name: "Confirmar archivo"});
    archiveConfirm.focus();
    fireEvent.click(archiveConfirm);
    const close = within(row).getByRole("button", {name: "Cerrar meta"});
    close.focus();
    await act(async () => resolveUpdate?.({...mutation, objective: {...objective, archived: true, revision: 1}}));
    await waitFor(() => expect(within(row).getByRole("button", {name: "Reactivar meta"})).toBeInTheDocument());
    expect(close).toHaveFocus();
  });

  const annualRule = {
    id: 42,
    name: "Seguro vivienda",
    kind: "expense",
    amount: 900,
    account: {id: 1, name: "Cuenta"},
    start_date: "2026-06-01", frequency: "yearly",
    active: true,
    day_of_month: 8,
  } as PlanningPayload["rules"][number];

  it("keeps a failed goal's key and draft when an annual reserve is prepared in between", async () => {
    const view = props();
    apiMock.createSavingsObjective.mockRejectedValueOnce(new TypeError("Sin conexión"));
    render(<PlanningSavingsObjectives {...view} rules={[annualRule]} />);
    fireEvent.click(screen.getByText("Añadir meta"));
    fireEvent.change(screen.getByLabelText("Nombre de la meta"), {target: {value: "  Emergencias  "}});
    fireEvent.change(screen.getByLabelText("Importe objetivo"), {target: {value: "1500.50"}});
    fireEvent.change(screen.getByLabelText("Fecha objetivo"), {target: {value: "2027-04-15"}});
    fireEvent.change(screen.getByLabelText("Prioridad"), {target: {value: "3"}});
    fireEvent.click(screen.getByRole("button", {name: "Crear meta"}));
    await waitFor(() => expect(view.setError).toHaveBeenCalledWith("Sin conexión"));
    fireEvent.click(screen.getByRole("button", {name: "Cerrar creación de meta"}));
    fireEvent.click(screen.getByRole("button", {name: "Preparar reserva anual"}));
    await waitFor(() => expect(view.setStatus).toHaveBeenCalledWith(expect.stringContaining("Reserva anual preparada")));
    fireEvent.click(await screen.findByRole("button", {name: "Cerrar meta"}));
    fireEvent.click(screen.getByRole("button", {name: "Añadir meta"}));
    expect(screen.getByLabelText("Nombre de la meta")).toHaveValue("  Emergencias  ");
    fireEvent.click(screen.getByRole("button", {name: "Crear meta"}));
    await waitFor(() => expect(screen.getByLabelText("Importe asignado")).toHaveFocus());
    expect(screen.queryByRole("dialog", {name: "Añadir meta"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar meta"}));
    fireEvent.click(screen.getByRole("button", {name: "Añadir meta"}));
    expect(screen.getByLabelText("Nombre de la meta")).toHaveValue("");
    const [[first], [reserve], [retry]] = apiMock.createSavingsObjective.mock.calls;
    expect(first).toMatchObject({name: "Emergencias", target_amount: "1500.50", target_date: "2027-04-15", priority: 3});
    expect(reserve.idempotency_key).not.toBe(first.idempotency_key);
    expect(retry).toEqual(first);
  });

  it("requests an annual reserve with an idempotency key", async () => {
    render(<PlanningSavingsObjectives {...props()} rules={[annualRule]} />);
    fireEvent.click(screen.getByRole("button", {name: "Preparar reserva anual"}));
    await waitFor(() => expect(apiMock.createSavingsObjective).toHaveBeenCalledOnce());
    expect(apiMock.createSavingsObjective.mock.calls[0][0]).toMatchObject({recurring_rule_id: 42});
    expect(apiMock.createSavingsObjective.mock.calls[0][0].idempotency_key).toMatch(/[0-9a-f-]{36}/);
  });

  it.each([0, 9])("focuses a new annual reserve after %i goals without opening unrelated entries", async (count) => {
    const annualObjective: SavingsObjective = {...objective, id: 41, name: annualRule.name, recurring_rule_id: annualRule.id, annual_reserve: {
      rule_id: annualRule.id, rule_name: annualRule.name, status: "active", due_date: "2027-06-01", months_remaining: 8, remaining_amount: 900, monthly_amount: 112.5,
    }};
    function AnnualFocusHarness() {
      const [items, setItems] = useState(() => Array.from({length: count}, (_, id) => ({...objective, id})));
      const refreshPlan = async () => setItems([...items, annualObjective]);
      return <PlanningSavingsObjectives {...props()} rules={[annualRule]} objectives={{...props().objectives, items}} refreshPlan={refreshPlan} />;
    }
    apiMock.createSavingsObjective.mockResolvedValue({...mutation, objective: annualObjective, created: true});
    render(<AnnualFocusHarness />);
    const trigger = screen.getByRole("button", {name: "Preparar reserva anual"});
    trigger.focus();
    fireEvent.click(trigger);
    const reserveInput = await screen.findByLabelText("Importe asignado");
    await waitFor(() => expect(reserveInput).toHaveFocus());
    expect(screen.getAllByRole("button", {name: /Gestionar meta/})).toHaveLength(Math.min(count, 4) + 1);
    fireEvent.click(screen.getByRole("button", {name: "Cerrar meta"}));
    expect(screen.getByRole("button", {name: `Gestionar meta ${annualRule.name}`})).toHaveFocus();
    expect(apiMock.createSavingsObjective).toHaveBeenCalledWith(expect.objectContaining({recurring_rule_id: 42}));
  });

  it("shows the suggested quota and lets the user unlink a reserve", async () => {
    const linkedObjective: SavingsObjective = {
      ...objective,
      recurring_rule_id: 42,
      annual_reserve: {
        rule_id: 42,
        rule_name: "Seguro vivienda",
        status: "active",
        due_date: "2027-06-01",
        months_remaining: 8,
        remaining_amount: 800,
        monthly_amount: 100,
      },
    };
    const unlinkView = {...props(), objectives: {...props().objectives, items: [linkedObjective]}};
    render(<PlanningSavingsObjectives {...unlinkView} />);
    const row = openObjective();
    expect(row).toHaveTextContent(/ahorro sugerido/i);
    expect(row).toHaveTextContent(/100/);
    fireEvent.click(within(row).getByRole("button", {name: "Editar detalles"}));
    const editForm = row.querySelector("form#planning-objective-edit-9") as HTMLElement;
    expect(within(editForm).queryByLabelText("Importe objetivo")).not.toBeInTheDocument();
    expect(within(editForm).getByText(/controla el pago anual/i)).toBeInTheDocument();
    fireEvent.click(within(row).getByRole("button", {name: "Desvincular pago anual"}));
    await waitFor(() => expect(apiMock.updateSavingsObjective).toHaveBeenCalledWith(
      9,
      {expected_revision: 0, recurring_rule_id: null},
    ));
  });
});
