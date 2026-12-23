import {cleanup, fireEvent, render, screen, within} from "@testing-library/react";
import {afterEach, describe, expect, it, vi} from "vitest";
import {ReviewTransactionCard} from "../ui/finance/ReviewTransactionCard";
import {reviewInlineDisplayValue} from "../ui/finance/reviewInlineFormatting";
import type {ReviewDecision, ReviewDisplayStatus, ReviewHistory, ReviewItem, ReviewPreparation} from "../ui/finance/ReviewItem";

const account = {id: "account-1", name: "Cuenta principal", color: "var(--entity-1)"};
const category = {id: "category-1", name: "Restaurantes", color: "var(--entity-2)"};

function item(overrides: Partial<ReviewItem> = {}): ReviewItem {
  return {
    id: "review-card-contract",
    description: "Reembolso de restaurante",
    date: "2026-09-09",
    signedAmount: 42.5,
    kind: "income",
    account,
    category,
    sourceLabel: "Banco",
    isRefund: true,
    attachmentCount: 1,
    status: "changed",
    changes: [{field: "amount", previous: 40, current: 42.5}],
    issues: [],
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("ReviewTransactionCard reusable contract", () => {
  it("renders metadata/changes/issues, keeps status axes independent, avoids checkbox double-toggle, and redacts private amounts", () => {
    render(
      <ReviewTransactionCard
        item={item()}
        statusLabel="Preparado"
        preparationKey="prepared"
        historyKey="changed"
        historyLabel="Modificado"
        decisionKey="pending"
        decisionLabel="Pendiente"
        attentionIssues={[{code: "description-review", message: "Confirma el concepto."}]}
        decisionActions={<button className="button primary" type="button">Incorporar</button>}
      />,
    );
    let card = screen.getByRole("article");
    expect(card).toHaveAttribute("data-review-state", "changed");
    expect(card).toHaveAttribute("data-review-preparation", "prepared");
    expect(card).toHaveAttribute("data-review-decision", "pending");
    expect(card).toHaveTextContent("Modificado");
    expect(card).toHaveTextContent("Preparado");
    expect(card).toHaveTextContent("Pendiente");
    expect(card).toHaveTextContent("Banco");
    expect(card.querySelector(".ui-review-history")).toHaveTextContent("Modificado");
    expect(card.querySelector(".ui-review-source-label")).toHaveTextContent("Banco");
    expect(card.querySelector(".ui-review-history")).not.toHaveTextContent("Banco");
    expect(card).toHaveTextContent("Reembolso");
    expect(card).toHaveTextContent("1 adjunto");
    expect(card).toHaveTextContent("Necesita atención");
    expect(card).toHaveTextContent("Confirma el concepto.");
    expect(within(card).getByRole("region", {name: "Cambio desde la última sincronización"})).toBeVisible();
    expect(within(card).queryByRole("button", {name: "Ver cambios"})).toBeNull();
    expect(within(card).getByLabelText(/Valor anterior:.*Valor actual:/)).toBeInTheDocument();
    expect(card).toHaveTextContent("Importe");
    expect(card).toHaveTextContent("Cuenta principal");
    expect(card).toHaveTextContent("Restaurantes");

    const axisCases: Array<{
      status: ReviewDisplayStatus;
      preparation: ReviewPreparation;
      history: ReviewHistory;
      decision: ReviewDecision;
    }> = [
      {status: "ready", preparation: "blocked", history: "unchanged", decision: "pending"},
      {status: "blocked", preparation: "prepared", history: "new", decision: "incorporated"},
      {status: "new", preparation: "needs_attention", history: "new", decision: "pending"},
      {status: "changed", preparation: "blocked", history: "changed", decision: "pending"},
      {status: "needs_attention", preparation: "prepared", history: "changed", decision: "pending"},
    ];
    for (const {status, preparation, history, decision} of axisCases) {
      cleanup();
      render(
        <ReviewTransactionCard
          item={item({id: `review-${status}-${preparation}`, status})}
          preparationKey={preparation}
          historyKey={history}
          decisionKey={decision}
        />,
      );
      card = screen.getByRole("article");
      const preparationAttribute = card.getAttribute("data-review-preparation");
      expect(card).toHaveAttribute("data-review-state", status);
      expect(card).toHaveAttribute("data-review-preparation", preparation);
      expect(card).toHaveAttribute("data-review-history", history);
      expect(card).toHaveAttribute("data-review-decision", decision);
      expect(["prepared", "needs_attention", "blocked"]).toContain(preparationAttribute);
      expect(["new", "changed", "ready"]).not.toContain(preparationAttribute);
    }

    cleanup();
    const onSelect = vi.fn();
    render(
      <ReviewTransactionCard
        item={item({id: "review-selectable"})}
        preparationKey="prepared"
        selectionMode
        selected
        onSelect={onSelect}
        selectionControl={<label><input type="checkbox" aria-label="Seleccionar" /><span>Seleccionar</span></label>}
      />,
    );
    card = screen.getByRole("article");
    expect(card).toHaveAttribute("data-review-selected", "true");
    expect(card).toHaveAttribute("data-review-selection-mode", "true");
    fireEvent.click(card);
    expect(onSelect).toHaveBeenCalledTimes(1);
    fireEvent.click(within(card).getByRole("checkbox"));
    expect(onSelect).toHaveBeenCalledTimes(1);

    cleanup();
    const reviewItem = item({changes: [
      {field: "amount", previous: 40, current: 42.5},
      {field: "date", previous: "2026-09-08", current: "2026-09-09"},
      {field: "date", previous: "", current: "2026-09-10"},
      {field: "kind", previous: "income", current: "expense"},
    ]});
    const {container, rerender} = render(<ReviewTransactionCard item={reviewItem} preparationKey="prepared" />);
    const history = screen.getByRole("region", {name: "Cambios desde la última sincronización"});
    expect(within(history).getAllByRole("listitem")).toHaveLength(4);
    expect(container).toHaveTextContent("42,50");
    expect(container).toHaveTextContent("09/09/2026");
    expect(container).toHaveTextContent("Sin dato");
    expect(within(history).getByLabelText("Tipo. Valor anterior: Ingreso. Valor actual: Gasto.")).toBeVisible();
    expect(history).not.toHaveTextContent(/income|expense/);
    expect(reviewInlineDisplayValue("date", "")).toBe("Sin fecha");
    expect(reviewInlineDisplayValue("kind", "income")).toBe("Ingreso");
    rerender(<ReviewTransactionCard item={reviewItem} privateAmounts preparationKey="prepared" />);
    expect(container).toHaveTextContent("••••••");
    expect(container).not.toHaveTextContent("42,50");
  });

  it("keeps attention separate from blocking and lets a chronological row render its own issues", () => {
    const props = {
      item: item({issues: [{code: "missing", message: "Falta la cuenta."}]}),
      attentionIssues: [{code: "review", message: "Revisa la fecha."}],
      preparationKey: "blocked",
    } as const;
    const {rerender} = render(<ReviewTransactionCard {...props} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Falta la cuenta.");
    expect(screen.getByText("Revisa la fecha.").closest('[role="status"]')).toBeVisible();
    rerender(<ReviewTransactionCard {...props} blockingIssueCount={0} />);
    expect(screen.queryByRole("alert")).toBeNull();
    rerender(<ReviewTransactionCard {...props} inlineContent="Cuenta" blockingIssueCount={2} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Hay 2 problemas que impiden la importación");
    expect(screen.queryByText("Revisa la fecha.")).toBeNull();
    rerender(<ReviewTransactionCard {...props} inlineContent="Cuenta" inlineDate="09/09" inlineIssues={<p role="alert">Campo pendiente</p>} />);
    expect(screen.getByRole("alert")).toHaveTextContent("Campo pendiente");
  });

  it("moves focus into the editor and restores it only when the editor closes", () => {
    const props = {item: item(), preparationKey: "prepared", onEdit: vi.fn(), editor: <input aria-label="Notas" />} as const;
    const {rerender} = render(<ReviewTransactionCard {...props} />);
    const trigger = screen.getByRole("button", {name: "Editar datos"});
    expect(trigger).not.toHaveFocus();
    rerender(<ReviewTransactionCard {...props} editing />);
    expect(screen.getByLabelText("Notas")).toHaveFocus();
    expect(trigger).toHaveAttribute("aria-controls", screen.getByRole("region", {name: /Editor de/}).id);
    rerender(<ReviewTransactionCard {...props} />);
    expect(trigger).toHaveFocus();
    expect(trigger).not.toHaveAttribute("aria-controls");
  });

  it("skips inactive editor fields and falls back to the editor region for read-only details", () => {
    const props = {item: item(), preparationKey: "prepared", onEdit: vi.fn()} as const;
    const editor = <><input type="hidden" /><button disabled>Bloqueado</button><input aria-label="Notas" /></>;
    const {rerender} = render(<ReviewTransactionCard {...props} editing editor={editor} />);
    expect(screen.getByLabelText("Notas")).toHaveFocus();
    rerender(<ReviewTransactionCard {...props} />);
    rerender(<ReviewTransactionCard {...props} editing editor={<p>Solo lectura</p>} />);
    expect(screen.getByRole("region", {name: /Editor de/})).toHaveFocus();
  });

  it("resolves reduced-motion exits on the next frame and cancels abandoned frames", () => {
    vi.useFakeTimers();
    vi.stubGlobal("matchMedia", () => ({matches: true}));
    try {
      const props = {item: item(), preparationKey: "prepared", onExitComplete: vi.fn()} as const;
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
      const props = {item: item(), preparationKey: "prepared", onExitComplete: latest} as const;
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
