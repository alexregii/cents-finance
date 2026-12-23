import {useAsyncAction} from "../shared/hooks/useAsyncAction";
import {act, cleanup, fireEvent, render, screen, waitFor} from "@testing-library/react";
import type {ComponentProps} from "react";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {ApiError} from "../shared/api/client";
import {setPrivacyMode} from "../format";
import type {BudgetCopyPreview} from "../features/planning/api";
import {BudgetCopyPanel} from "../features/planning/BudgetCopyPanel";

const apiMock = vi.hoisted(() => ({previewBudgetCopy: vi.fn(), copyBudgets: vi.fn()}));
vi.mock("../features/planning/api", () => ({planningApi: apiMock}));

const preview: BudgetCopyPreview = {
  ok: true,
  source_month: "2026-07",
  target_month: "2026-08",
  preview_token: "signed-preview",
  items: [
    {category: {id: 1, display_name: "Comida", active: true, kind: "expense"}, source_limit: "125.00", destination_limit: null, status: "new", can_copy: true, selected_by_default: true},
    {category: {id: 2, display_name: "Vivienda", active: true, kind: "expense"}, source_limit: "300.00", destination_limit: "275.00", status: "existing", can_copy: true, selected_by_default: false},
    {category: {id: 3, display_name: "Archivada", active: false, kind: "expense"}, source_limit: "40.00", destination_limit: null, status: "inactive", can_copy: false, selected_by_default: false},
  ],
};

const renderPanel = (overrides: Partial<ComponentProps<typeof BudgetCopyPanel>> = {}) => {
  const props = {
    targetMonth: "2026-08",
    onClose: vi.fn(),
    onApplied: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  function Panel({month = props.targetMonth}: {month?: string}) {
    const [copying, copy] = useAsyncAction();
    return <BudgetCopyPanel {...props} targetMonth={month} copying={copying} copy={copy} />;
  }
  const view = render(<Panel />);
  return {...props, changeMonth: (month: string) => view.rerender(<Panel month={month} />)};
};

function resetScenario() {
  cleanup();
  vi.clearAllMocks();
  setPrivacyMode(false);
  apiMock.previewBudgetCopy.mockResolvedValue(preview);
  apiMock.copyBudgets.mockResolvedValue({ok: true, created: 1, updated: 1, unchanged: 0, budget_ids: [21, 22]});
}

beforeEach(resetScenario);
afterEach(resetScenario);

describe("BudgetCopyPanel", () => {
  it("does not offer to copy a preview signed for a different destination", async () => {
    apiMock.previewBudgetCopy.mockResolvedValueOnce({...preview, target_month: "2026-09"});
    renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    expect(await screen.findByText(/Vista previa:|La vista previa corresponde/)).toHaveRole("alert");
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    expect(apiMock.copyBudgets).not.toHaveBeenCalled();
  });

  it("requires an explicit choice for overwrites even when the preview marks all categories by default", async () => {
    apiMock.previewBudgetCopy.mockResolvedValueOnce({...preview, items: preview.items.map((item) => ({...item, selected_by_default: true}))});
    renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    const [food, housing, archived] = await screen.findAllByRole("checkbox");
    expect(food).toBeChecked();
    expect(housing).not.toBeChecked();
    expect(archived).not.toBeChecked();
    fireEvent.click(food);
    fireEvent.click(housing);
    fireEvent.click(food);
    fireEvent.click(screen.getByRole("button", {name: "Copiar 2 presupuestos"}));
    await waitFor(() => expect(apiMock.copyBudgets).toHaveBeenCalledWith("signed-preview", [2, 1]));
  });

  it("ignores late previews and copy completion after changing the destination and returning", async () => {
    let finishPreview!: (payload: BudgetCopyPreview) => void;
    let finishCopy!: () => void;
    apiMock.previewBudgetCopy.mockReturnValueOnce(new Promise((resolve) => {finishPreview = resolve;}));
    apiMock.copyBudgets.mockReturnValueOnce(new Promise((resolve) => {
      finishCopy = () => resolve({created: 1, budget_ids: [11]});
    }));
    const {changeMonth, onApplied, onClose} = renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    const signal: AbortSignal = apiMock.previewBudgetCopy.mock.calls[0][2];
    expect(signal.aborted).toBe(false);
    changeMonth("2026-09");
    expect(signal.aborted).toBe(true);
    changeMonth("2026-08");
    await act(async () => finishPreview(preview));
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    fireEvent.click(await screen.findByRole("button", {name: "Copiar 1 presupuesto"}));
    expect(apiMock.copyBudgets).toHaveBeenCalledOnce();
    changeMonth("2026-09");
    changeMonth("2026-08");
    await act(async () => finishCopy());
    expect(onApplied).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
  });

  it("previews new/existing/inactive limits, hides amounts under privacy, and applies selected copies with focus", async () => {
    renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    expect(await screen.findByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.")).toBeInTheDocument();
    expect(apiMock.previewBudgetCopy).toHaveBeenCalledWith("2026-07", "2026-08", expect.any(AbortSignal));
    expect(apiMock.copyBudgets).not.toHaveBeenCalled();
    expect(screen.getByRole("checkbox", {name: "Copiar presupuesto de Comida"})).toBeChecked();
    expect(screen.getByRole("checkbox", {name: "Sobrescribir presupuesto de Vivienda"})).not.toBeChecked();
    expect(screen.getByRole("checkbox", {name: "Copiar presupuesto de Archivada"})).toBeDisabled();

    resetScenario();
    let finishCopy!: () => void;
    apiMock.copyBudgets.mockReturnValueOnce(new Promise((resolve) => {
      finishCopy = () => resolve({ok: true, created: 1, updated: 1, unchanged: 0, budget_ids: [21, 22]});
    }));
    const props = renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    await screen.findByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.");
    fireEvent.click(screen.getByRole("checkbox", {name: "Sobrescribir presupuesto de Vivienda"}));
    const copy = screen.getByRole("button", {name: "Copiar 2 presupuestos"});
    copy.focus();
    fireEvent.click(copy);
    await waitFor(() => expect(copy).toHaveAttribute("aria-busy", "true"));
    expect(copy).toHaveFocus();
    expect(apiMock.copyBudgets).toHaveBeenCalledWith("signed-preview", [1, 2]);
    finishCopy();
    await waitFor(() => expect(props.onApplied).toHaveBeenCalledWith(21, "Copia completada: 1 presupuesto nuevo, 1 presupuesto actualizado."));
    expect(screen.getByRole("region", {name: "Copiar presupuestos de otro mes"})).toHaveAttribute("aria-busy", "false");
    expect(props.onClose).toHaveBeenCalledOnce();
    expect(props.onClose).toHaveBeenCalledWith(false);

    resetScenario();
    setPrivacyMode(true);
    apiMock.previewBudgetCopy.mockResolvedValueOnce({...preview, items: preview.items.filter((item) => item.status === "existing")});
    renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    await screen.findByText("Vista previa: 0 presupuestos nuevos, 1 presupuesto existente y 0 categorías inactivas.");
    expect(screen.queryByText(/125\.00|300\.00|275\.00|40\.00/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", {name: "Selecciona presupuestos"})).toHaveAttribute("aria-disabled", "true");
    const amounts = [...document.querySelectorAll(".budget-copy-item-copy small")].map((item) => item.textContent || "");
    expect(amounts).toHaveLength(1);
    expect(amounts.every((value) => value.includes("•••• €"))).toBe(true);
  });

  it("clears a stale preview without moving focus into the inactive plan", async () => {
    let reject!: () => void;
    apiMock.copyBudgets.mockReturnValueOnce(new Promise((_, fail) => {
      reject = () => fail(new ApiError("El presupuesto de destino cambió.", 409));
    }));
    renderPanel();
    const source = screen.getByLabelText("Mes de origen");
    fireEvent.change(source, {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    fireEvent.click(await screen.findByRole("button", {name: "Copiar 1 presupuesto"}));
    const panel = source.closest("#planning-budget-copy-panel")!;
    panel.setAttribute("inert", "");
    await act(async () => reject());
    expect(source).not.toHaveFocus();
    panel.removeAttribute("inert");
    expect(source).toHaveValue("2026-07");
    expect(screen.queryByRole("button", {name: "Copiar 1 presupuesto"})).toBeNull();
    expect(screen.getByText(/Genera una nueva vista previa/)).toBeVisible();
  });

  it("clears stale 409 previews with source focus and preserves selection on network retry", async () => {
    apiMock.copyBudgets.mockRejectedValueOnce(new ApiError("El presupuesto de destino cambió.", 409));
    renderPanel();
    const sourceMonth = screen.getByLabelText("Mes de origen");
    fireEvent.change(sourceMonth, {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    await screen.findByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.");
    fireEvent.click(screen.getByRole("button", {name: "Copiar 1 presupuesto"}));
    expect(await screen.findByRole("alert")).toHaveTextContent("Genera una nueva vista previa antes de reintentar.");
    await waitFor(() => expect(sourceMonth).toHaveFocus());
    expect(screen.queryByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.")).not.toBeInTheDocument();

    resetScenario();
    apiMock.copyBudgets
      .mockRejectedValueOnce(new Error("Sin conexión."))
      .mockResolvedValueOnce({ok: true, created: 0, updated: 0, unchanged: 1, budget_ids: [21]});
    const retryProps = renderPanel();
    fireEvent.change(screen.getByLabelText("Mes de origen"), {target: {value: "2026-07"}});
    fireEvent.click(screen.getByRole("button", {name: "Ver vista previa"}));
    await screen.findByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.");
    fireEvent.click(screen.getByRole("button", {name: "Copiar 1 presupuesto"}));
    await screen.findByRole("alert");
    expect(screen.getByRole("checkbox", {name: "Copiar presupuesto de Comida"})).toBeChecked();
    expect(screen.getByText("Vista previa: 1 presupuesto nuevo, 1 presupuesto existente y 1 categoría inactiva.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Copiar 1 presupuesto"}));
    await waitFor(() => expect(retryProps.onApplied).toHaveBeenCalledWith(21, "Copia completada: 1 presupuesto ya coincidía con el origen."));
    expect(apiMock.copyBudgets).toHaveBeenCalledTimes(2);
    expect(apiMock.copyBudgets).toHaveBeenNthCalledWith(1, "signed-preview", [1]);
    expect(apiMock.copyBudgets).toHaveBeenNthCalledWith(2, "signed-preview", [1]);
  });
});
