import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {PlanningSavingsGoal} from "../features/planning/PlanningSavingsGoal";
import type {PlanningPayload} from "../shared/model/planning";

const apiMock = vi.hoisted(() => ({updateSavingsGoal: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: apiMock}));

const goal: PlanningPayload["goal"] = {configured: true, active: true, percentage: 15, minimum: 100, target: 100};

function resetScenario() {
  cleanup();
  vi.clearAllMocks();
  apiMock.updateSavingsGoal.mockResolvedValue({ok: true, goal});
}

describe("PlanningSavingsGoal", () => {
  beforeEach(resetScenario);

  it("keeps a closed savings draft protected until reset", () => {
    const {container} = render(<PlanningSavingsGoal goal={goal} refreshMargin={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} />);
    const open = screen.getByRole("button", {name: "Editar objetivo de ahorro"});
    fireEvent.click(open);
    fireEvent.change(screen.getByLabelText("Porcentaje"), {target: {value: "20"}});
    fireEvent.click(screen.getByRole("button", {name: "Cerrar objetivo de ahorro"}));
    expect(container.querySelector('[data-unsaved-draft="planning"]')).not.toBeNull();
    fireEvent.click(open);
    fireEvent.click(screen.getByRole("button", {name: "Restablecer"}));
    expect(screen.getByLabelText("Porcentaje")).toHaveValue("15");
    expect(container.querySelector("[data-unsaved-draft]")).toBeNull();
  });

  it("distinguishes cleared savings fields from an explicit zero", async () => {
    render(<PlanningSavingsGoal goal={goal} refreshMargin={vi.fn()} setError={vi.fn()} setStatus={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    const save = screen.getByRole("button", {name: "Guardar objetivo"});
    for (const label of ["Porcentaje", "Mínimo mensual"]) {
      const field = screen.getByLabelText(label);
      fireEvent.change(field, {target: {value: ""}});
      expect(field).toHaveValue("");
      fireEvent.click(save);
      expect(apiMock.updateSavingsGoal).not.toHaveBeenCalled();
      fireEvent.change(field, {target: {value: "0"}});
    }
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.updateSavingsGoal).toHaveBeenCalledWith({percentage: "0", minimum: "0", active: true}));
  });

  it("keeps the submitted amount while awaiting the margin and respects a later focus change", async () => {
    let reject!: () => void;
    const refreshMargin = vi.fn(() => new Promise<void>((_, fail) => {reject = () => fail(new Error("Sin margen"));}));
    const props = {refreshMargin, setError: vi.fn(), setStatus: vi.fn()};
    const panel = (percentage: number) => <>
      <button>Mes del plan</button>
      <PlanningSavingsGoal {...props} goal={{...goal, percentage}} />
    </>;
    const view = render(panel(15));
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"}));
    await screen.findByRole("button", {name: "Actualizando margen…"});
    const month = screen.getByRole("button", {name: "Mes del plan"});
    month.focus();
    view.rerender(panel(22));
    await act(async () => reject());
    expect(screen.getByLabelText("Porcentaje")).toHaveValue("15");
    expect(month).toHaveFocus();
    fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"}));
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();
    expect(refreshMargin).toHaveBeenCalledOnce();
  });

  it("keeps the margin retry available without focusing a hidden form", async () => {
    let reject!: () => void;
    const margin = new Promise<void>((_, fail) => {reject = () => fail(new Error("Sin margen"));});
    const refreshMargin = vi.fn().mockReturnValueOnce(margin).mockResolvedValue(undefined);
    const panel = (active: boolean) => <div inert={!active}>
      <PlanningSavingsGoal goal={goal} refreshMargin={refreshMargin} setError={vi.fn()} setStatus={vi.fn()} />
    </div>;
    const {rerender} = render(panel(true));
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    const save = screen.getByRole("button", {name: "Guardar objetivo"});
    fireEvent.click(save);
    await screen.findByRole("button", {name: "Actualizando margen…"});
    save.blur();
    rerender(panel(false));
    await act(async () => reject());
    expect(document.body).toHaveFocus();
    rerender(panel(true));
    const retry = screen.getByRole("button", {name: /Reintentar/});
    expect(retry).toBeEnabled();
    expect(retry).not.toHaveAttribute("aria-disabled", "true");
    expect(document.body).toHaveFocus();
    fireEvent.click(retry);
    await waitFor(() => expect(retry).not.toBeInTheDocument());
    expect(refreshMargin).toHaveBeenCalledTimes(2);
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();
  });

  it("follows refreshed values until editing, then keeps the draft until the margin is confirmed", async () => {
    const props = {refreshMargin: vi.fn().mockResolvedValue(undefined), setError: vi.fn(), setStatus: vi.fn()};
    const view = render(<PlanningSavingsGoal {...props} goal={goal} />);
    view.rerender(<PlanningSavingsGoal {...props} goal={{...goal, percentage: 18}} />);
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    const percentage = screen.getByLabelText("Porcentaje");
    expect(percentage).toHaveValue("18");
    fireEvent.change(percentage, {target: {value: "23"}});
    view.rerender(<PlanningSavingsGoal {...props} goal={{...goal, percentage: 21}} />);
    expect(percentage).toHaveValue("23");
    fireEvent.click(screen.getByRole("button", {name: "Guardar objetivo"}));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledWith({percentage: "23", minimum: "100", active: true});
    expect(screen.getByLabelText("Porcentaje")).toHaveValue("21");
  });

  it("retains focus during PUT and margin GET retries, and preserves draft on PUT rejection", async () => {
    let acceptWrite!: () => void;
    let rejectRefresh!: (reason: Error) => void;
    let finishRetry!: () => void;
    apiMock.updateSavingsGoal.mockImplementationOnce(() => new Promise((resolve) => {
      acceptWrite = () => resolve({ok: true, goal: {...goal, percentage: 20}});
    }));
    const refreshMargin = vi.fn()
      .mockImplementationOnce(() => new Promise((_, reject) => {rejectRefresh = reject;}))
      .mockImplementationOnce(() => new Promise((resolve) => {finishRetry = () => resolve(undefined);}));
    const setError = vi.fn();
    const setStatus = vi.fn();
    render(<PlanningSavingsGoal goal={goal} refreshMargin={refreshMargin} setError={setError} setStatus={setStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));

    const percentage = screen.getByLabelText("Porcentaje");
    fireEvent.change(percentage, {target: {value: "20"}});
    let save = screen.getByRole("button", {name: "Guardar objetivo"});
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce());
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(save).toHaveFocus();
    fireEvent.click(save);
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();

    await act(async () => {acceptWrite();});
    await waitFor(() => expect(refreshMargin).toHaveBeenCalledOnce());
    const firstReadRetry = screen.getByRole("button", {name: "Actualizando margen…"});
    expect(firstReadRetry).toHaveAttribute("aria-disabled", "true");
    expect(firstReadRetry).toHaveAttribute("aria-busy", "true");
    fireEvent.click(firstReadRetry);
    expect(refreshMargin).toHaveBeenCalledOnce();
    await act(async () => {rejectRefresh(new Error("Plan no disponible"));});
    await waitFor(() => expect(setStatus).toHaveBeenCalledWith("Objetivo guardado; margen pendiente de actualizar."));
    expect(save).toHaveAttribute("aria-disabled", "true");
    expect(percentage).toHaveValue("20");

    const retryMargin = screen.getByRole("button", {name: "Reintentar actualización del margen"});
    expect(retryMargin).toHaveFocus();
    fireEvent.click(retryMargin);
    await waitFor(() => expect(refreshMargin).toHaveBeenCalledTimes(2));
    expect(retryMargin).toHaveAttribute("aria-disabled", "true");
    expect(retryMargin).toHaveAttribute("aria-busy", "true");
    fireEvent.click(retryMargin);
    expect(refreshMargin).toHaveBeenCalledTimes(2);
    await act(async () => {finishRetry();});
    await waitFor(() => expect(retryMargin).not.toBeInTheDocument());
    expect(setStatus).toHaveBeenLastCalledWith("Objetivo guardado y margen actualizado.");
    expect(screen.getByRole("button", {name: "Editar objetivo de ahorro"})).toHaveFocus();
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledOnce();

    resetScenario();
    apiMock.updateSavingsGoal.mockRejectedValueOnce(new Error("No se pudo guardar el objetivo."))
      .mockResolvedValueOnce({ok: true, goal: {...goal, minimum: 180}});
    const retryPutMargin = vi.fn().mockResolvedValue(undefined);
    const retryPutError = vi.fn();
    const retryPutStatus = vi.fn();
    render(<PlanningSavingsGoal goal={goal} refreshMargin={retryPutMargin} setError={retryPutError} setStatus={retryPutStatus} />);
    fireEvent.click(screen.getByRole("button", {name: "Editar objetivo de ahorro"}));
    const minimum = screen.getByLabelText("Mínimo mensual");
    fireEvent.change(minimum, {target: {value: "180"}});
    save = screen.getByRole("button", {name: "Guardar objetivo"});
    save.focus();
    fireEvent.click(save);
    await waitFor(() => expect(retryPutError).toHaveBeenCalledWith("No se pudo guardar el objetivo."));
    expect(minimum).toHaveValue("180");
    expect(save).toHaveFocus();
    fireEvent.click(save);
    await waitFor(() => expect(retryPutStatus).toHaveBeenCalledWith("Objetivo guardado y margen actualizado."));
    expect(apiMock.updateSavingsGoal).toHaveBeenCalledTimes(2);
    expect(retryPutMargin).toHaveBeenCalledOnce();
  });
});
