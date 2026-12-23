import {cleanup, fireEvent, render, screen, waitFor, within} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import type {PreparedReview} from "../features/review/adapters/reviewAdapterTypes";
import {ReviewRuleGroups} from "../features/review/ReviewRuleGroups";
import type {ReviewRuleConflict, ReviewRuleGroup} from "../features/review/reviewRuleModel";

const preparedRow = (sourceId: number) => ({
  source: "bank",
  sourceId,
  item: {
    description: `Compra agrupada ${sourceId}`,
    date: "2026-10-20",
    signedAmount: -12,
    account: {name: "Cuenta diaria"},
  },
} as unknown as PreparedReview);

const makeGroup = (count: number): ReviewRuleGroup => ({
  id: "bank:bank:12:expense:7:1",
  source: "bank",
  accountId: 12,
  batchId: null,
  kind: "expense",
  rule: {id: 7, description: "Compra agrupada", category: {id: 1, display_name: "Comida"}} as ReviewRuleGroup["rule"],
  rows: Array.from({length: count}, (_, index) => preparedRow(index + 1)),
});

const conflict = (): ReviewRuleConflict => ({
  prepared: preparedRow(51),
  matches: [],
  reason: "Varias reglas coinciden con categorías distintas.",
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ReviewRuleGroups", () => {
  it("prevents opening another batch while a row action is pending", () => {
    const group = makeGroup(2);
    const onApply = vi.fn();
    const view = (disabled: boolean) => <ReviewRuleGroups groups={[group]} conflicts={[]} focusTargetId="bank-review" disabled={disabled} onApply={onApply} />;
    const panel = render(view(true));
    expect(screen.getByRole("button", {name: /Ver detalle/})).toBeDisabled();
    panel.rerender(view(false));
    fireEvent.click(screen.getByRole("button", {name: /Ver detalle/}));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    panel.rerender(view(true));
    fireEvent.click(screen.getByRole("button", {name: /Importando|Importar 2 movimientos/}));
    expect(onApply).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("handles 50-row exclusion preview, concurrent apply guard/retry, empty guidance, and conflict isolation", async () => {
    const group = makeGroup(50);
    const onApply = vi.fn().mockResolvedValue(true);
    render(<ReviewRuleGroups groups={[group]} conflicts={[]} focusTargetId="bank-review" onApply={onApply} />);
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: /Ver detalle/}));
    const preview = screen.getByRole("dialog", {name: "Importar movimientos Compra agrupada"});
    expect(within(preview).getAllByRole("checkbox")).toHaveLength(50);
    expect(within(preview).getByLabelText(/^Total:/)).toHaveTextContent(/600,00/);
    fireEvent.click(within(preview).getByRole("checkbox", {name: /^Compra agrupada 1\s/}));
    expect(within(preview).getByLabelText(/^Total:/)).toHaveTextContent(/588,00/);
    expect(within(preview).getByText("1 queda pendiente en Revisión")).toBeInTheDocument();
    fireEvent.click(within(preview).getByRole("button", {name: "Ocultar importes"}));
    expect(within(preview).queryByLabelText(/^Total:/)).toBeNull();
    expect(within(preview).getAllByLabelText("Importe oculto")).toHaveLength(50);
    expect(onApply).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", {name: "Importar 49 movimientos"}));
    await waitFor(() => expect(onApply).toHaveBeenCalledWith(group, group.rows.slice(1)));

    cleanup();
    const smallGroup = makeGroup(2);
    let releaseFirst!: (result: boolean) => void;
    const onConcurrentApply = vi.fn()
      .mockImplementationOnce(() => new Promise<boolean>((resolve) => {releaseFirst = resolve;}))
      .mockResolvedValueOnce(true);
    render(<ReviewRuleGroups groups={[smallGroup]} conflicts={[]} focusTargetId="bank-review" onApply={onConcurrentApply} />);
    fireEvent.click(screen.getByRole("button", {name: /Ver detalle/}));
    const apply = screen.getByRole("button", {name: "Importar 2 movimientos"});
    fireEvent.click(apply);
    fireEvent.click(screen.getByRole("button", {name: "Cerrar resumen"}));
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    await waitFor(() => expect(apply).toHaveAttribute("aria-busy", "true"));
    fireEvent.click(apply);
    expect(onConcurrentApply).toHaveBeenCalledTimes(1);
    releaseFirst(false);
    await waitFor(() => expect(apply).not.toHaveAttribute("aria-busy"));
    expect(screen.getByRole("alert")).toHaveTextContent("No se pudieron importar todos los movimientos");
    fireEvent.click(apply);
    await waitFor(() => expect(onConcurrentApply).toHaveBeenCalledTimes(2));

    cleanup();
    const onEmptyApply = vi.fn();
    const {rerender} = render(<ReviewRuleGroups groups={[]} conflicts={[]} focusTargetId="bank-review" onApply={onEmptyApply} />);
    expect(screen.queryByRole("region", {name: "Grupos por regla"})).not.toBeInTheDocument();
    rerender(<ReviewRuleGroups groups={[]} conflicts={[conflict()]} focusTargetId="bank-review" onApply={onEmptyApply} />);
    expect(screen.getByRole("region", {name: "Grupos por regla"})).toBeInTheDocument();
    const button = screen.getByRole("button", {name: "Revisar 1 fila por separado"});
    fireEvent.click(button);
    expect(screen.getByRole("dialog", {name: "Revisión individual"})).toBeVisible();
    expect(screen.getByText("Varias reglas coinciden con categorías distintas.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", {name: "Cerrar"}));
    expect(button).toHaveFocus();
    fireEvent.click(button);
    const panel = (active: boolean) => <ReviewRuleGroups groups={[]} conflicts={[conflict()]} active={active} focusTargetId="bank-review" onApply={onEmptyApply} />;
    rerender(panel(false));
    expect(screen.queryByRole("dialog")).toBeNull();
    rerender(panel(true));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(onEmptyApply).not.toHaveBeenCalled();
  });
});
