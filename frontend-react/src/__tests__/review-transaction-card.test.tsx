import {fireEvent, render, screen, within} from "@testing-library/react";
import {describe, expect, it, vi} from "vitest";
import {ReviewChanges} from "../ui/finance/ReviewChanges";
import {ReviewTransactionCard} from "../ui/finance/ReviewTransactionCard";
import {reviewInlineDisplayValue} from "../ui/finance/reviewInlineFormatting";

const cardProps = {
  item: {id: "bank:41", status: "changed"},
  preparationKey: "prepared", historyKey: "changed", decisionKey: "pending",
  content: "Reembolso de restaurante",
} as const;

describe("ReviewTransactionCard", () => {
  it("keeps state, history, preparation and decision independent in the compact layout", () => {
    const {rerender} = render(<ReviewTransactionCard {...cardProps} editing
      historyKey="reopened" preparationKey="blocked" />);
    const card = screen.getByRole("article");
    expect(card).toHaveAttribute("data-review-item", "bank:41");
    expect(card).toHaveAttribute("data-review-layout", "compact");
    expect(card).toHaveAttribute("data-review-state", "changed");
    expect(card).toHaveAttribute("data-review-preparation", "blocked");
    expect(card).toHaveAttribute("data-review-history", "reopened");
    expect(card).toHaveAttribute("data-review-reopened", "true");
    expect(card).toHaveAttribute("data-review-editing", "true");
    expect(card).toHaveAttribute("data-review-decision", "pending");
    rerender(<ReviewTransactionCard {...cardProps} decisionKey="incorporated" />);
    expect(card).not.toHaveAttribute("data-review-reopened");
    expect(card).toHaveAttribute("data-review-preparation", "prepared");
    expect(card).toHaveAttribute("data-review-decision", "incorporated");
    expect(card).toHaveAttribute("data-review-editing", "false");
  });

  it("selects the whole row without double toggling the checkbox or intercepting controls", () => {
    const onSelect = vi.fn();
    const content = <>
      <strong>Compra</strong>
      <label><input type="checkbox" onChange={onSelect} />Seleccionar</label>
      <button><span>Detalles</span></button>
    </>;
    const {rerender} = render(<ReviewTransactionCard {...cardProps} onSelect={onSelect} content={content} />);
    fireEvent.click(screen.getByText("Compra"));
    expect(onSelect).not.toHaveBeenCalled();
    rerender(<ReviewTransactionCard {...cardProps} selectionMode selected onSelect={onSelect} content={content} />);
    const card = screen.getByRole("article");
    expect(card).toHaveAttribute("data-review-selected", "true");
    expect(card).toHaveAttribute("data-review-selection-mode", "true");
    fireEvent.click(screen.getByText("Compra"));
    expect(onSelect).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByText("Seleccionar"));
    expect(screen.getByRole("checkbox")).toBeChecked();
    expect(onSelect).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByText("Detalles"));
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("shows field changes inside the card and redacts private amounts in accessible text", () => {
    const changes = [
      {field: "amount", previous: 40, current: 42.5},
      {field: "date", previous: "2026-09-08", current: "2026-09-09"},
      {field: "date", previous: "", current: "2026-09-10"},
      {field: "kind", previous: "income", current: "expense"},
    ] as const;
    const card = (privateAmounts: boolean) => <ReviewTransactionCard {...cardProps}
      content={<ReviewChanges changes={changes} privateAmounts={privateAmounts} />} />;
    const {container, rerender} = render(card(false));
    const history = screen.getByRole("region", {name: "Cambios desde la última sincronización"});
    expect(within(history).getAllByRole("listitem")).toHaveLength(4);
    expect(within(history).getByLabelText(/Importe\. Valor anterior: 40,00.*Valor actual: 42,50/)).toHaveTextContent(/40,00.*42,50/);
    expect(within(history).getByLabelText("Fecha. Valor anterior: 08/09/2026. Valor actual: 09/09/2026.")).toHaveTextContent(/08\/09\/2026.*09\/09\/2026/);
    expect(within(history).getByLabelText("Fecha. Valor anterior: Sin dato. Valor actual: 10/09/2026.")).toHaveTextContent(/Sin dato.*10\/09\/2026/);
    expect(within(history).getByLabelText("Tipo. Valor anterior: Ingreso. Valor actual: Gasto.")).toBeVisible();
    expect(history).not.toHaveTextContent(/income|expense/);
    expect(reviewInlineDisplayValue("date", "")).toBe("Sin fecha");
    expect(reviewInlineDisplayValue("kind", "income")).toBe("Ingreso");
    rerender(card(true));
    expect(container).toHaveTextContent("••••••");
    expect(container).not.toHaveTextContent(/40,00|42,50/);
    expect(within(container).queryByLabelText(/40,00|42,50/)).toBeNull();
  });

  it("resolves reduced-motion exits on the next frame and cancels abandoned frames", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({matches: true}));
    try {
      const props = {...cardProps, onExitComplete: vi.fn()} as const;
      const {rerender} = render(<ReviewTransactionCard {...props} exiting />);
      expect(props.onExitComplete).not.toHaveBeenCalled();
      rerender(<ReviewTransactionCard {...props} />);
      vi.advanceTimersToNextFrame();
      expect(props.onExitComplete).not.toHaveBeenCalled();
      rerender(<ReviewTransactionCard {...props} exiting />);
      vi.advanceTimersToNextFrame();
      expect(props.onExitComplete).toHaveBeenCalledOnce();
      vi.advanceTimersByTime(300);
      expect(props.onExitComplete).toHaveBeenCalledOnce();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it("finishes an exit once with the latest callback, ignoring child events and cancelling interrupted exits", () => {
    vi.useFakeTimers();
    try {
      const first = vi.fn(), latest = vi.fn();
      const props = {...cardProps, onExitComplete: latest} as const;
      const {rerender} = render(<ReviewTransactionCard {...props} exiting onExitComplete={first} />);
      const article = screen.getByRole("article");
      const transition = (target: Element, propertyName: string) =>
        fireEvent(target, Object.assign(new Event("transitionend", {bubbles: true}), {propertyName}));
      rerender(<ReviewTransactionCard {...props} exiting />);
      transition(article.firstElementChild!, "grid-template-rows");
      transition(article, "opacity");
      expect(latest).not.toHaveBeenCalled();
      transition(article, "grid-template-rows");
      expect(latest).toHaveBeenCalledOnce();
      transition(article, "grid-template-rows");
      vi.advanceTimersByTime(300);
      expect(first).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledOnce();
      rerender(<ReviewTransactionCard {...props} />);
      rerender(<ReviewTransactionCard {...props} exiting />);
      rerender(<ReviewTransactionCard {...props} />);
      vi.advanceTimersByTime(300);
      expect(latest).toHaveBeenCalledOnce();
      rerender(<ReviewTransactionCard {...props} exiting />);
      vi.advanceTimersByTime(300);
      expect(latest).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
